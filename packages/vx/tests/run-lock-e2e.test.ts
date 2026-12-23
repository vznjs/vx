// Two vx processes on one workspace serialize (item 216): the second waits
// for the first, says so after a second, and both finish green with the
// tree intact — the race of item 215 (both cleaning and restoring one
// `dist/`) cannot start.
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, readdirSync, utimesSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { storedKeys } from './helpers/stored-artifact.js'
import { addProject, gitIn, gitInit, gitInitCommit, makeWorkspace } from './helpers/workspace.js'
import { run } from './helpers/orchestrator.js'
import { acquireRunLock, runLockPath } from '../src/orchestrator/run-lock.js'
import { resolveStoreRoot } from '../src/workspace/workspace.js'

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')
const CACHE_DIR = path.resolve(import.meta.dir, '../src/cache/cache-dir.ts')
const TIMEOUT = 30_000

/**
 * Whether another connection has the SQLite file open: the exclusive lock
 * `holdStore` waits for, tried once.
 */
function openElsewhere(file: string): boolean {
  const db = new Database(file)
  try {
    db.exec('PRAGMA busy_timeout = 0')
    db.exec('PRAGMA locking_mode = EXCLUSIVE')
    db.exec('BEGIN EXCLUSIVE')
    db.exec('ROLLBACK')
    return false
  } catch (err) {
    if ((err as { code?: string }).code === 'SQLITE_BUSY') return true
    throw err
  } finally {
    db.close()
  }
}

const SLOW = `
  export default {
    tasks: {
      build: {
        // Held until the test writes \`release\`: a fixed sleep let a second
        // run that started slowly under load take the lock inside the notice's
        // one second, and the row saw no notice (item 1047).
        exec: { command: 'touch started && while [ ! -f release ]; do sleep 0.05; done && mkdir -p dist && echo hi > dist/out.txt' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
      },
    },
  }
`
const MANY = `
  export default {
    tasks: {
      build: {
        exec: { command: 'mkdir -p dist && for i in $(seq 1 200); do echo hi > dist/out$i.txt; done' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
      },
    },
  }
`

async function vx(
  cwd: string,
  args: string[],
  onOutput?: (chunk: string) => void,
  env: Record<string, string | undefined> = {},
): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, BIN, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, NO_COLOR: '1', ...env },
  })
  const read = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
    const decoder = new TextDecoder()
    let text = ''
    for await (const bytes of stream) {
      const chunk = decoder.decode(bytes, { stream: true })
      text += chunk
      onOutput?.(chunk)
    }
    return text
  }
  const [out, err, code] = await Promise.all([read(proc.stdout), read(proc.stderr), proc.exited])
  return { code, out, err }
}

describe('two runs on one workspace', () => {
  let root: string
  beforeEach(async () => {
    root = await makeWorkspace({ prefix: 'vx-run-lock-e2e-' })
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'the second waits for the first and says so; both finish green',
    async () => {
      await addProject(root, 'app', { config: SLOW, files: { 'src/index.js': 'export {}\n' } })
      const git = gitIn(root)
      git('add', '-A')
      git('commit', '-q', '-m', 'init')
      const first = vx(root, ['run', 'build', '--all'])
      // The second starts once the first's task is RUNNING — a marker the
      // task writes, never a head start: 300 ms was not enough for the
      // first run to reach the lock on a loaded CI runner, so the second
      // took it and the two swapped roles (the Linux job on #403).
      const started = path.join(root, 'packages', 'app', 'started')
      const deadline = Date.now() + 10_000
      while (!existsSync(started)) {
        if (Date.now() > deadline) throw new Error('the first run never started its task')
        await new Promise((r) => setTimeout(r, 20))
      }
      // The first holds the lock until the second says it is waiting, or
      // for ten seconds: then the notice either came or never will.
      let heard = ''
      const second = vx(root, ['run', 'build', '--all'], (chunk) => (heard += chunk))
      const notice = /\[vx\] waiting for another vx run \(pid \d+\) on this workspace to finish…/
      const until = Date.now() + 10_000
      while (!notice.test(heard) && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 20))
      }
      await writeFile(path.join(root, 'packages', 'app', 'release'), '')
      const [a, b] = await Promise.all([first, second])
      expect(`${a.code}\n${a.err}`).toStartWith('0\n')
      expect(`${b.code}\n${b.err}`).toStartWith('0\n')
      expect(b.out + b.err).toMatch(
        /\[vx\] waiting for another vx run \(pid \d+\) on this workspace to finish…/,
      )
      expect(a.out + a.err).not.toContain('waiting for another vx run')
      // The second run found the first's outputs current: a hit, no rebuild.
      expect(b.out + b.err).toMatch(/local 1✓/)
    },
    TIMEOUT,
  )

  it(
    'the race of item 215 cannot start: cold outputs, warm cache, two runs, four rounds',
    async () => {
      await addProject(root, 'app', { config: MANY, files: { 'src/index.js': 'export {}\n' } })
      const git = gitIn(root)
      git('add', '-A')
      git('commit', '-q', '-m', 'init')
      const warm = await vx(root, ['run', 'build', '--all'])
      expect(`${warm.code}\n${warm.err}`).toStartWith('0\n')
      const dist = path.join(root, 'packages', 'app', 'dist')
      for (let round = 0; round < 4; round++) {
        await rm(dist, { recursive: true, force: true })
        const [a, b] = await Promise.all([
          vx(root, ['run', 'build', '--all']),
          vx(root, ['run', 'build', '--all']),
        ])
        expect(`${round}:${a.code}\n${a.err}`).toStartWith(`${round}:0\n`)
        expect(`${round}:${b.code}\n${b.err}`).toStartWith(`${round}:0\n`)
        expect(a.out + a.err + b.out + b.err).not.toContain('internal error')
        expect((await Array.fromAsync(new Bun.Glob('out*.txt').scan({ cwd: dist }))).length).toBe(
          200,
        )
      }
    },
    TIMEOUT,
  )

  it(
    '`vx cache clean` waits for a run on the workspace before it evicts',
    async () => {
      // A prune beside a run deleted the artifacts the run had just probed
      // as hits (upstream survey, nx#36688); the run now re-runs such a task,
      // but a prune on the same workspace need not make it. Held here by
      // this process, as a run holds it.
      await addProject(root, 'app', { config: MANY, files: { 'src/index.js': 'export {}\n' } })
      const git = gitIn(root)
      git('add', '-A')
      git('commit', '-q', '-m', 'init')
      expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
      const cacheDir = path.join(root, '.vx', 'cache')
      const artifacts = (): string[] => storedKeys(cacheDir)
      expect(artifacts()).toHaveLength(1)
      // A use within the last hour counts as now (ACCESS_REFRESH_MS), so
      // the entry is aged by its row, not by a wait.
      const db = new Database(path.join(cacheDir, 'cache.db'))
      db.run('UPDATE entries SET accessed_at = 0')
      db.close()

      const release = await acquireRunLock(root, { log: () => {} })
      let released = false
      try {
        const proc = Bun.spawn([process.execPath, BIN, 'cache', 'clean', '--older-than', '1s'], {
          cwd: root,
          stdout: 'pipe',
          stderr: 'pipe',
          env: { ...process.env, NO_COLOR: '1' },
        })
        const out = new Response(proc.stdout).text()
        const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader()
        let err = ''
        while (!err.includes('waiting for another vx run')) {
          const chunk = await reader.read()
          if (chunk.done) throw new Error(`prune never waited: ${err}${await out}`)
          err += new TextDecoder().decode(chunk.value)
        }
        // A status line, as a run says it, not a warning: `! vx  [vx] waiting…`.
        expect(err).toMatch(
          new RegExp(
            `^\\[vx\\] waiting for another vx run \\(pid ${process.pid}\\) on this workspace`,
            'm',
          ),
        )
        expect(artifacts()).toHaveLength(1)
        await release()
        released = true
        expect(await proc.exited).toBe(0)
        expect(await out).toContain('  1 entry\n')
        expect(artifacts()).toEqual([])
      } finally {
        if (!released) await release()
      }
    },
    TIMEOUT,
  )

  it(
    '`vx cache clean` with no bound sizes the cache after the run it waited for',
    async () => {
      // The clear measured what it would delete, then waited for the run:
      // what the run saved meanwhile was deleted but not counted ("freed
      // 24 MB" for 76 MB).
      await addProject(root, 'app', { config: MANY, files: { 'src/index.js': 'export {}\n' } })
      const git = gitIn(root)
      git('add', '-A')
      git('commit', '-q', '-m', 'init')
      expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
      const cacheDir = path.join(root, '.vx', 'cache')
      const release = await acquireRunLock(root, { log: () => {} })
      let released = false
      try {
        const proc = Bun.spawn(
          [process.execPath, BIN, 'cache', 'clean', '--format', 'json', '--cache-dir', cacheDir],
          { cwd: root, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1' } },
        )
        const out = new Response(proc.stdout).text()
        const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader()
        let err = ''
        while (!err.includes('waiting for another vx run')) {
          const chunk = await reader.read()
          if (chunk.done) throw new Error(`clear never waited: ${err}${await out}`)
          err += new TextDecoder().decode(chunk.value)
        }
        // What the holding run saves while the clear waits.
        await writeFile(path.join(cacheDir, 'saved-meanwhile'), new Uint8Array(3_000_000))
        await release()
        released = true
        expect(await proc.exited).toBe(0)
        expect(JSON.parse(await out).bytesFreed).toBeGreaterThanOrEqual(3_000_000)
        expect(existsSync(cacheDir)).toBe(false)
      } finally {
        if (!released) await release()
      }
    },
    TIMEOUT,
  )

  it(
    'a run waiting for the lock holds neither the index nor the store open',
    async () => {
      // A run opened both, then waited for the lock; a clean took the lock,
      // then waited for every process with the store open: each waited on
      // the other for ever. A clean deleting the store under a run opening
      // it crashed that run (SQLiteError: disk I/O error).
      await addProject(root, 'app', { config: MANY, files: { 'src/index.js': 'export {}\n' } })
      const git = gitIn(root)
      git('add', '-A')
      git('commit', '-q', '-m', 'init')
      expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
      // The gate keeps a fixture's whole cache in its index (VX_CACHE_DIR);
      // a store, where there is one, is probed too.
      const store = await resolveStoreRoot(root, null)
      const files = [
        path.join(root, '.vx', 'cache', 'cache.db'),
        ...(store === null ? [] : [path.join(store, 'store.db')]),
      ]
      for (const file of files) expect(existsSync(file)).toBe(true)
      const release = await acquireRunLock(root, { log: () => {} })
      let released = false
      try {
        let heard = ''
        let waiting!: () => void
        const said = new Promise<void>((r) => (waiting = r))
        const run = vx(root, ['run', 'build', '--all'], (chunk) => {
          heard += chunk
          if (heard.includes('waiting for another vx run')) waiting()
        })
        await Promise.race([said, run])
        expect(heard).toContain(`waiting for another vx run (pid ${process.pid})`)
        expect(files.filter(openElsewhere)).toEqual([])
        await release()
        released = true
        const r = await run
        expect(`${r.code}\n${r.err}`).toStartWith('0\n')
      } finally {
        if (!released) await release()
      }
    },
    TIMEOUT,
  )

  it(
    '`vx cache clean` from a task of a run on the workspace is refused, not left waiting',
    async () => {
      // The run holds the lock until it ends and the prune waited for it:
      // a wait with no end. The row's own timeout bounds it (macOS has no
      // `timeout`).
      await addProject(root, 'app', {
        config: `export default { tasks: { prune: { exec: { command: '${process.execPath} ${BIN} cache clean --older-than 30d' } } } }`,
      })
      // A commit gives the repository a shared store, which the run holds too.
      gitInitCommit(root)
      const home = path.join(root, 'home')
      const r = await vx(root, ['run', 'prune', '--all'], undefined, {
        HOME: home,
        VX_CACHE_DIR: undefined,
      })
      expect(r.code).toBe(1)
      expect(r.out + r.err).toContain(
        'runs inside task app#prune of a vx run on this workspace, which holds its run lock until it ends',
      )
      expect(r.out + r.err).toContain('failed (exit 1)')
    },
    TIMEOUT,
  )

  it(
    'nor is a clean of the run’s store from another worktree, or of every store',
    async () => {
      const task = (cd: string, flag: string) =>
        `{ exec: { command: 'cd ${cd} && ${process.execPath} ${BIN} cache clean ${flag}' } }`
      const other = `${root}-other`
      await addProject(root, 'app', {
        config: `export default { tasks: { tree: ${task('../../wt', '')}, all: ${task(other, '--global')} } }`,
      })
      expect((await vx(root, ['lock'])).code).toBe(0)
      gitInitCommit(root)
      gitIn(root)('worktree', 'add', '-q', 'wt')
      mkdirSync(other)
      gitInit(other)
      const env = { HOME: path.join(root, 'home'), VX_CACHE_DIR: undefined }
      try {
        for (const t of ['tree', 'all']) {
          const r = await vx(root, ['run', t, '--all'], undefined, env)
          expect(r.out + r.err).toContain(
            `runs inside task app#${t} of a vx run that holds the cache store`,
          )
        }
        // A run with a cache directory of its own holds no store: nothing to wait for.
        const r = await vx(root, ['run', 'all', '--all'], undefined, {
          ...env,
          VX_CACHE_DIR: path.join(root, 'named'),
        })
        expect(`${r.code}\n${r.out + r.err}`).toStartWith('0\n')
      } finally {
        await rm(other, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  it(
    'a finished run leaves no lock directory behind',
    async () => {
      // The release was fired and forgotten at close, and the CLI exits as
      // soon as run() resolves — so every CLI run left its lock directory
      // in the temp dir (658 after one day's gates, 2026-09-16). The next
      // run reclaimed it, so nothing ever waited; the litter is the finding.
      await addProject(root, 'app', { config: MANY, files: { 'src/index.js': 'export {}\n' } })
      const git = gitIn(root)
      git('add', '-A')
      git('commit', '-q', '-m', 'init')
      const r = await vx(root, ['run', 'build', '--all'])
      expect(r.code).toBe(0)
      expect(existsSync(runLockPath(root))).toBe(false)
    },
    TIMEOUT,
  )

  it(
    'a run that waited lists the files saved during its wait',
    async () => {
      // Held until the test writes `release`, as SLOW is.
      const HOLD = `export default { tasks: { hold: { exec: { command: 'touch started && while [ ! -f release ]; do sleep 0.05; done' } } } }`
      const CAT = `export default { tasks: { build: { exec: { command: 'mkdir -p dist && cat src/*.txt > dist/o.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }`
      await addProject(root, 'held', { config: HOLD })
      await addProject(root, 'app', { config: CAT, files: { 'src/a.txt': 'v1\n' } })
      const git = gitIn(root)
      git('add', '-A')
      git('commit', '-q', '-m', 'init')
      const app = path.join(root, 'packages', 'app')
      expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
      const first = vx(root, ['run', 'held#hold'])
      const started = path.join(root, 'packages', 'held', 'started')
      const deadline = Date.now() + 10_000
      while (!existsSync(started)) {
        if (Date.now() > deadline) throw new Error('the first run never started its task')
        await new Promise((r) => setTimeout(r, 20))
      }
      let heard = ''
      const second = vx(root, ['run', 'build', '--all'], (chunk) => (heard += chunk))
      const until = Date.now() + 10_000
      while (!heard.includes('waiting for another vx run') && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 20))
      }
      // Saved while the second run waits: a tracked file's edit and a new file.
      await writeFile(path.join(app, 'src', 'a.txt'), 'v2\n')
      await writeFile(path.join(app, 'src', 'b.txt'), 'new\n')
      await writeFile(path.join(root, 'packages', 'held', 'release'), '')
      const [a, b] = await Promise.all([first, second])
      expect(`${a.code}\n${a.err}`).toStartWith('0\n')
      expect(`${b.code}\n${b.err}`).toStartWith('0\n')
      expect(heard).toContain('waiting for another vx run')
      // It was "up-to-date" over v1: the file list was taken before the wait.
      expect(await Bun.file(path.join(app, 'dist', 'o.txt')).text()).toBe('v2\nnew\n')
    },
    TIMEOUT,
  )

  it(
    'a run that waited for a shared cache directory lists the files saved meanwhile',
    async () => {
      const CAT = `export default { tasks: { build: { exec: { command: 'mkdir -p dist && cat src/*.txt > dist/o.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }`
      await addProject(root, 'app', { config: CAT, files: { 'src/a.txt': 'v1\n' } })
      const git = gitIn(root)
      git('add', '-A')
      git('commit', '-q', '-m', 'init')
      const app = path.join(root, 'packages', 'app')
      const shared = `${root}-cache`
      const args = ['run', 'build', '--all', '--cache-dir', shared]
      try {
        expect((await vx(root, args)).code).toBe(0)
        // Another workspace's `vx cache clean` of the directory holds it.
        const release = path.join(app, 'release')
        const holder = Bun.spawn(
          [
            process.execPath,
            '-e',
            `const { holdCacheDir } = await import(${JSON.stringify(CACHE_DIR)})
             const free = await holdCacheDir(${JSON.stringify(shared)}, 'exclusive', () => {})
             console.log('held')
             while (!(await Bun.file(${JSON.stringify(release)}).exists())) await Bun.sleep(20)
             free()`,
          ],
          { stdout: 'pipe', stderr: 'inherit' },
        )
        const first = await holder.stdout.getReader().read()
        expect(new TextDecoder().decode(first.value)).toContain('held')
        let heard = ''
        const second = vx(root, args, (chunk) => (heard += chunk))
        const until = Date.now() + 10_000
        while (!heard.includes('waiting for a vx cache clean') && Date.now() < until) {
          await new Promise((r) => setTimeout(r, 20))
        }
        await writeFile(path.join(app, 'src', 'a.txt'), 'v2\n')
        await writeFile(release, '')
        await holder.exited
        const b = await second
        expect(`${b.code}\n${b.err}`).toStartWith('0\n')
        expect(heard).toContain('waiting for a vx cache clean')
        expect(await Bun.file(path.join(app, 'dist', 'o.txt')).text()).toBe('v2\n')
      } finally {
        await rm(shared, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  // `vx last` answered "what happened" with the run before the killed one: ok.
  it(
    'vx last names a later run that was killed, and no run that is live or over',
    async () => {
      await addProject(root, 'app', { config: SLOW, files: { 'src/index.js': 'export {}\n' } })
      const app = path.join(root, 'packages', 'app')
      const last = async () => {
        const text = await vx(root, ['last'])
        const json = JSON.parse((await vx(root, ['last', '--format', 'json'])).out) as {
          killedAfter?: { pid: number }
        }
        return { said: text.out.includes('was killed before it ended'), pid: json.killedAfter?.pid }
      }
      const quiet = { said: false, pid: undefined }
      await writeFile(path.join(app, 'release'), '')
      expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
      expect(await last()).toEqual(quiet)
      await rm(path.join(app, 'release'))
      await rm(path.join(app, 'started'))
      const run = Bun.spawn([process.execPath, BIN, 'run', 'build', '--all', '--force'], {
        cwd: root,
        env: { ...process.env },
        stdout: 'ignore',
        stderr: 'ignore',
      })
      const deadline = Date.now() + 10_000
      while (!existsSync(path.join(app, 'started'))) {
        if (Date.now() > deadline) throw new Error('the run never started its task')
        await Bun.sleep(20)
      }
      expect(await last()).toEqual(quiet)
      run.kill('SIGKILL')
      await run.exited
      await writeFile(path.join(app, 'release'), '')
      expect(await last()).toEqual({ said: true, pid: run.pid })
      // A run killed after it wrote its record is the one shown, not a later one:
      // it took the lock before its own end.
      const shown = JSON.parse((await vx(root, ['last', '--format', 'json'])).out) as {
        invocation: { endedAt: number }
      }
      const lock = runLockPath(root)
      const [entry] = readdirSync(lock)
      const taken = new Date(shown.invocation.endedAt)
      utimesSync(path.join(lock, entry!), taken, taken)
      expect(await last()).toEqual(quiet)
      expect((await vx(root, ['run', 'build', '--all'])).code).toBe(0)
      expect(await last()).toEqual(quiet)
    },
    TIMEOUT,
  )
})

describe('taking turns', () => {
  let root: string
  beforeEach(async () => {
    root = await makeWorkspace({ prefix: 'vx-run-lock-turns-' })
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it(
    'the waiting notice is a status line, never a warning the footer counts',
    async () => {
      await addProject(root, 'app', { config: MANY, files: { 'src/index.js': 'export {}\n' } })
      // Another process holds the lock (this one's own takings nest) until
      // its stdin closes.
      const holder = Bun.spawn(
        [
          process.execPath,
          '-e',
          `const { acquireRunLock } = await import(${JSON.stringify(path.resolve(import.meta.dir, '../src/orchestrator/run-lock.ts'))})
           const release = await acquireRunLock(${JSON.stringify(root)}, { log: () => {} })
           console.log('held')
           for await (const _ of Bun.stdin.stream()) {}
           await release()`,
        ],
        { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' },
      )
      const reader = holder.stdout.getReader()
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('held')
      const statuses: string[] = []
      const warnings: string[] = []
      const heard = (line: string): void => {
        if (line.includes('waiting for another vx run')) void holder.stdin.end()
      }
      try {
        const r = await run({
          cwd: root,
          tasks: ['build'],
          log: {
            status: (line) => {
              statuses.push(line)
              heard(line)
            },
            warn: (line) => {
              warnings.push(line)
              heard(line)
            },
            taskStdout() {},
            taskStderr() {},
            taskComplete() {},
          },
        })
        expect(r.ok).toBe(true)
      } finally {
        void holder.stdin.end()
        await holder.exited
      }
      expect(warnings.join('\n')).not.toContain('waiting for another')
      expect(statuses.join('\n')).toContain(
        `[vx] waiting for another vx run (pid ${holder.pid}) on this workspace to finish…`,
      )
    },
    TIMEOUT,
  )
})
