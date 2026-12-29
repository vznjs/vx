// "Never do anything twice" (2026-09-24), held as syscall COUNTS: a
// strace of each code path, filtered to the calls vx's own process makes
// on the paths it owns. Each row pins a repeat that was removed:
//
//   - the shell and git were looked up on PATH by every spawn (a stat per
//     PATH entry each time; 2,800 stats for `sh` on a 200-task run);
//   - opening the cache made the directory with `mkdir -p` and then asked
//     `access` whether it could write it, asked whether `cache.db` existed
//     before asking whether it was writable, and probed `.gitignore`
//     before creating it;
//   - releasing the run lock removed its directory with `rm -r`, an unlink
//     that fails EISDIR, an open and a listing before the rmdir;
//   - the workspace fingerprint stat'ed each file before reading it;
//   - a hit restored into a tree without its outputs walked the output
//     globs twice (the check, then the clean) and asked realpath about the
//     missing output directory (X-161, X-163);
//   - a hit stat'ed its artifact file to prove it was there, which an
//     artifact inline in the index (v33) is by its row;
//   - a tree hit's restore asked about its tree three times, its project
//     directory and the staging directory twice each, and the walk asked
//     about a missing output directory the link check had just found
//     absent (2026-11-07);
//   - each save stat'ed the inputs of every task under it, so a file at
//     the bottom of a chain was stat'ed once per task above it (a 9,603-
//     task cold run went from 120 s to 288 s, 2026-11-21);
//   - a look at a running task's tree read every process's stat on the
//     machine, four times a second for the whole run (2026-11-21);
//   - judging a sandboxed task's write records resolved each record's path
//     anew: a test shard's thousands held vx's loop 2.6 s, past the DTE
//     relay's 6 s silence on a busy CI worker, which lost the worker
//     (CI run 46013136782);
//   - a sandboxed task behind groups resolved each output folder it may read
//     for its grants, its links, its report, its notes and its judgement,
//     and walked it: 500 such builds spent 6 s of 30 on it (2026-12-24).
//
// Unsafe: strace ptraces its tracee, which a sandboxed shard cannot host.
// Linux only — strace is Linux's. CI's Linux job installs strace for the
// sandbox, and VX_REQUIRE_SANDBOX (set there) turns its absence into a
// failure instead of a skip.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Cache } from '../src/cache/index.js'
import { SANDBOX_SRC } from './helpers/core-index.js'
import { isInline } from './helpers/stored-artifact.js'
import { addProject, gitIn, gitInitCommit, makeWorkspace } from './helpers/workspace.js'

const SRC = path.resolve(import.meta.dir, '..', 'src')
const TIMEOUT = 30_000

function required(): boolean {
  const v = process.env['VX_REQUIRE_SANDBOX']
  return v !== undefined && v !== '' && v !== '0' && v.toLowerCase() !== 'false'
}

const strace = process.platform === 'linux' ? Bun.which('strace') : null
if (process.platform === 'linux' && strace === null && required()) {
  throw new Error('syscall-repeats: strace is not on PATH and VX_REQUIRE_SANDBOX is set')
}

interface Call {
  name: string
  path: string
  args: string
}

/**
 * Run `script` (TypeScript, may import from `$SRC` or `$SANDBOX`) under strace; return the
 * file-system calls of the bun process itself — every thread of it, and
 * none of the children it spawned (a process that went on to execve).
 */
async function trace(dir: string, script: string): Promise<Call[]> {
  const file = path.join(dir, `script-${Math.random().toString(36).slice(2)}.ts`)
  const log = `${file}.strace`
  await writeFile(file, script.replaceAll('$SANDBOX', SANDBOX_SRC).replaceAll('$SRC', SRC))
  const p = Bun.spawnSync({
    cmd: [
      strace!,
      '-f',
      '-qq',
      '-s',
      '4096',
      '-e',
      'trace=%file,%process',
      '-o',
      log,
      process.execPath,
      file,
    ],
    // strace reads paths from the tracee's memory: vx stays dumpable.
    env: { ...process.env, VX_DEBUG_DUMPABLE: '1' },
    cwd: dir,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(`${p.exitCode}\n${p.stderr.toString()}`).toStartWith('0\n')
  const lines = (await readFile(log, 'utf8')).split('\n')
  const root = /^(\d+)/.exec(lines[0]!)![1]!
  const children = new Set<string>()
  const parent = new Map<string, string>()
  for (const l of lines) {
    const m = /^(\d+)\s+(\w+)\(/.exec(l)
    if (m === null) continue
    if (m[2] === 'execve' && m[1] !== root) children.add(m[1]!)
    const r = /\) = (\d+)$/.exec(l)
    if (r !== null && ['vfork', 'clone', 'clone3', 'fork'].includes(m[2]!)) parent.set(r[1]!, m[1]!)
  }
  for (let grew = true; grew;) {
    grew = false
    for (const [c, p] of parent) {
      if (children.has(p) && !children.has(c)) {
        children.add(c)
        grew = true
      }
    }
  }
  const pending = new Map<string, string>()
  const calls: Call[] = []
  for (const l of lines) {
    const m = /^(\d+)\s+(.*)$/.exec(l)
    if (m === null || children.has(m[1]!)) continue
    let rest = m[2]!
    if (rest.endsWith('<unfinished ...>')) {
      pending.set(m[1]!, rest.slice(0, -'<unfinished ...>'.length))
      continue
    }
    const resumed = /^<\.\.\. (\w+) resumed>(.*)$/.exec(rest)
    if (resumed !== null) {
      rest = (pending.get(m[1]!) ?? `${resumed[1]}(`) + resumed[2]
      pending.delete(m[1]!)
    }
    const call = /^(\w+)\((?:AT_FDCWD, )?"([^"]*)"(.*)$/.exec(rest)
    if (call !== null) calls.push({ name: call[1]!, path: call[2]!, args: call[3]! })
  }
  return calls
}

/** The calls on `p`, named the way the kernel's variants mean them. */
function on(calls: readonly Call[], p: string): string[] {
  return calls
    .filter((c) => c.path === p)
    .map((c) => {
      if (c.name === 'faccessat' || c.name === 'faccessat2') return 'access'
      if (c.name === 'unlinkat') return c.args.includes('AT_REMOVEDIR') ? 'rmdir' : 'unlink'
      if (c.name === 'lstat' || /AT_SYMLINK_NOFOLLOW/.test(c.args)) return 'lstat'
      if (c.name === 'newfstatat' || c.name === 'statx' || c.name === 'fstatat64') return 'stat'
      return c.name
    })
}

/** Lookups a PATH walk makes: a stat or access probe of `<dir>/<name>`. */
function lookups(calls: readonly Call[], name: string): number {
  return calls.filter(
    (c) =>
      c.path.endsWith(`/${name}`) &&
      /^(stat|lstat|newfstatat|statx|access|faccessat2?)$/.test(c.name),
  ).length
}

describe.skipIf(strace === null)('what vx asks the kernel once', () => {
  let dir: string

  beforeAll(async () => {
    // Canonical: strace prints the paths the script passes, and the script
    // derives them from this.
    dir = await mkdtemp(path.join(os.tmpdir(), 'vx-syscalls-'))
  })

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it(
    'opening the cache: one access each for the directory and the database, one exclusive create for .gitignore',
    async () => {
      const cacheDir = path.join(dir, 'open', '.vx', 'cache')
      await mkdir(path.dirname(path.dirname(cacheDir)))
      const script = `
        import { Cache } from '$SRC/cache/index.js'
        new Cache(${JSON.stringify(cacheDir)}).close()
      `
      const cold = await trace(dir, script)
      const warm = await trace(dir, script)
      const vxOwn = (calls: Call[], p: string): string[] =>
        on(calls, p).filter((n) => n !== 'lstat' && n !== 'openat' && n !== 'stat')
      // A cold open makes the directory (the recursive mkdir asks the leaf
      // before its parent) and knows the rest: an empty directory it made
      // holds no database and no ignore file.
      // `statfs`: a network file system takes an index of its own.
      expect(vxOwn(cold, cacheDir)).toEqual(['statfs', 'access', 'mkdir', 'mkdir'])
      expect(vxOwn(cold, path.join(cacheDir, 'cache.db'))).toEqual([])
      // The default `.vx/cache` keeps its ignore beside it, in `.vx/.gitignore`.
      const ignoreFile = path.join(path.dirname(cacheDir), '.gitignore')
      expect(on(cold, ignoreFile)).toEqual(['openat'])
      // A warm open: no mkdir, no existence probe before the write probe.
      expect(vxOwn(warm, cacheDir)).toEqual(['statfs', 'access'])
      expect(vxOwn(warm, path.join(cacheDir, 'cache.db'))).toEqual(['access'])
      const ignore = warm.filter((c) => c.path === ignoreFile)
      expect(ignore.map((c) => c.name)).toEqual(['openat'])
      expect(ignore[0]!.args).toContain('O_EXCL')
      expect(ignore[0]!.args).toContain('EEXIST')
    },
    TIMEOUT,
  )

  it(
    'taking and releasing the run lock: five calls, nothing read back',
    async () => {
      const locks = path.join(dir, 'locks')
      await mkdir(locks)
      const calls = await trace(
        dir,
        `
        import { acquireRunLock, runLockPath } from '$SRC/orchestrator/run-lock.js'
        const release = await acquireRunLock('/ws', { dir: ${JSON.stringify(locks)}, log: () => {} })
        await release()
        `,
      )
      const { runLockPath } = await import('../src/orchestrator/run-lock.js')
      const lockDir = runLockPath('/ws', locks)
      // Built beside its name and renamed onto it, left by unlinking this
      // taking's own entry: that unlink is the proof no other run reclaimed
      // the lock, so nothing is read back (run-lock.ts, item 759).
      const lockCalls = calls
        .filter(
          (c) =>
            c.path.startsWith(`${lockDir}/`) ||
            c.path.startsWith(`${lockDir}.`) ||
            c.path === lockDir,
        )
        .map(
          (c) =>
            `${on([c], c.path)[0]} ${c.path
              .slice(lockDir.length)
              .replace(/h-\d+-(\d+|x)-\d+/g, '<entry>')
              .replace(/^\.<entry>\.[a-z0-9]+/, '.<staging>')}`,
        )
      expect(lockCalls).toEqual([
        'mkdir .<staging>',
        'openat .<staging>/<entry>',
        'rename .<staging>',
        'unlink /<entry>',
        'rmdir ',
      ])
    },
    TIMEOUT,
  )

  it(
    'the claimed root files: one probe per claimed file, and one read of each present one',
    async () => {
      const root = path.join(dir, 'fp')
      await mkdir(root)
      await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages: []\n')
      await writeFile(path.join(root, 'bun.lock'), '{}\n')
      const claimed = ['bun.lock', 'bunfig.toml', '.npmrc']
      const calls = await trace(
        dir,
        `
        import { readClaimedFiles } from '$SRC/workspace/index.js'
        await readClaimedFiles(${JSON.stringify(root)}, ${JSON.stringify(claimed)})
        `,
      )
      // A probe ahead of the read (load-reads.ts): most candidates are
      // absent, and a failed open costs more than a stat that answers "no".
      // A root file no plugin claims is not looked at.
      for (const f of [...claimed, 'pnpm-workspace.yaml']) {
        const expected = f === 'bun.lock' ? ['stat', 'openat'] : claimed.includes(f) ? ['stat'] : []
        expect([f, on(calls, path.join(root, f))]).toEqual([f, expected])
      }
    },
    TIMEOUT,
  )

  it(
    'the task shell is looked up once per process, not once per task',
    async () => {
      const bin = path.join(dir, 'proj', 'node_modules', '.bin')
      await mkdir(bin, { recursive: true })
      const tasks = (n: number): string => `
        import { runCommand } from '$SRC/exec/runner.js'
        const env = { PATH: ${JSON.stringify(bin)} + ':' + process.env.PATH }
        for (let i = 0; i < ${n}; i++) {
          const r = await runCommand({ command: 'true', cwd: ${JSON.stringify(dir)}, env })
          if (r.exitCode !== 0) throw new Error('task failed')
        }
      `
      const one = lookups(await trace(dir, tasks(1)), 'sh')
      const four = lookups(await trace(dir, tasks(4)), 'sh')
      expect(one).toBeGreaterThan(0)
      expect(four).toBe(one)
    },
    TIMEOUT,
  )

  it(
    'a hit restored into a tree without its outputs: one walk, no realpath of the missing directory',
    async () => {
      const root = await makeWorkspace({ dir, git: false })
      // `dist` dated in the future keeps the primed run from snapshotting it
      // (a snapshot waits out the racy window): a run slow enough under load
      // to pass that window left a snapshot, and the hit then probed `dist`
      // once more to check it, one in about ten runs.
      const proj = await addProject(root, 'p', {
        config: `export default { tasks: { build: {
          exec: { command: 'mkdir -p dist && cp src/a.txt dist/out.txt && touch -t 209901010000 dist' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
        } } }\n`,
        files: { 'src/a.txt': 'a' },
      })
      const lock = Bun.spawnSync({
        cmd: [process.execPath, path.join(SRC, 'bin.ts'), 'lock'],
        cwd: root,
        stderr: 'pipe',
      })
      expect(`${lock.exitCode}\n${lock.stderr.toString()}`).toBe('0\n')
      gitInitCommit(root)
      const vx = ['run', 'build', '--all']
      const prime = Bun.spawnSync({
        cmd: [process.execPath, path.join(SRC, 'bin.ts'), ...vx],
        // The traced run's env: a spawn with none gets the startup env,
        // without the preload's VX_CACHE_DIR, and so another cache.
        env: { ...process.env, VX_DEBUG_DUMPABLE: '1' },
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      expect(`${prime.exitCode}\n${prime.stderr.toString()}`).toStartWith('0\n')
      await rm(path.join(proj, 'dist'), { recursive: true })
      const calls = await trace(
        dir,
        `
        process.chdir(${JSON.stringify(root)})
        process.argv.splice(2, Infinity, ...${JSON.stringify(vx)})
        await import('$SRC/bin.ts')
        `,
      )
      // The hit's tree check, then the link check, whose "absent" the walk,
      // the clean and the copy-out take (the copy-out asked again, 2026-11-23);
      // the directory is built in `.vx/tmp/` and renamed in whole. The
      // restore's marks ask once more whether it is a link (`realNames`): a
      // write through a linked head must be marked where it landed, or a
      // reader replays the old bytes.
      expect(on(calls, path.join(proj, 'dist'))).toEqual(['lstat', 'lstat', 'lstat', 'openat'])
    },
    TIMEOUT,
  )

  it(
    "the re-check's command start: one stamp file a run, not one per cached task",
    async () => {
      const root = await makeWorkspace({ dir, git: false })
      for (const name of ['a', 'b', 'c']) {
        await addProject(root, name, {
          config: `export default { tasks: { build: {
            exec: { command: 'mkdir -p dist && cp src/s.txt dist/' },
            inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
          } } }\n`,
          files: { 'src/s.txt': name },
        })
      }
      const lock = Bun.spawnSync({
        cmd: [process.execPath, path.join(SRC, 'bin.ts'), 'lock'],
        cwd: root,
        stderr: 'pipe',
      })
      expect(`${lock.exitCode}\n${lock.stderr.toString()}`).toBe('0\n')
      gitInitCommit(root)
      const calls = await trace(
        dir,
        `
        process.chdir(${JSON.stringify(root)})
        process.argv.splice(2, Infinity, 'run', 'build', '--all')
        await import('$SRC/bin.ts')
        `,
      )
      // The lag's measure makes it and each of the three misses writes it
      // through the held fd. Made, stat'ed and removed per task, it was
      // twelve calls (2026-11-11).
      const stamps = calls.filter((c) => path.basename(c.path).startsWith('.vx-clock-'))
      expect(stamps.map((c) => (c.name === 'unlinkat' ? 'unlink' : c.name))).toEqual([
        'openat',
        'unlink',
      ])
    },
    TIMEOUT,
  )

  it(
    'keys with no index OID to trust: a file several tasks read is stat-ed twice a run, not per task',
    async () => {
      const root = await makeWorkspace({ dir, git: false })
      // `ident` drops every index OID (a clean filter may rewrite bytes at
      // the same size), so each input is hashed from the worktree.
      await writeFile(path.join(root, '.gitattributes'), '* ident\n')
      await mkdir(path.join(root, 'shared'))
      await writeFile(path.join(root, 'shared', 'a.txt'), 'a')
      // `gen` runs first and saves, so the cold run's keys are taken after a
      // write and leave no fold memo: the next run derives every key.
      await addProject(root, 'gen', {
        config: `export default { tasks: { build: {
          exec: { command: 'mkdir -p out && echo x > out/x.txt' },
          inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true,
        } } }\n`,
        files: { 'src/g.txt': 'g' },
      })
      // Three declarations, so the workspace listing resolves three times.
      for (const [name, extra] of [
        ['a', []],
        ['b', ['b-only/**']],
        ['c', ['c-only/**']],
      ] as const) {
        await addProject(root, name, {
          config: `export default { tasks: { build: {
            dependsOn: ['gen#build'],
            exec: { command: 'mkdir -p dist && cp ../../shared/a.txt dist/' },
            inputs: { files: ['src/**'], workspaceFiles: ${JSON.stringify(['shared/**', ...extra])} },
            outputs: { files: ['dist/**'] }, cache: true,
          } } }\n`,
          files: { 'src/s.txt': name },
        })
      }
      const lock = Bun.spawnSync({
        cmd: [process.execPath, path.join(SRC, 'bin.ts'), 'lock'],
        cwd: root,
        stderr: 'pipe',
      })
      expect(`${lock.exitCode}\n${lock.stderr.toString()}`).toBe('0\n')
      gitInitCommit(root)
      const vx = ['run', 'build', '--all']
      const prime = Bun.spawnSync({
        cmd: [process.execPath, path.join(SRC, 'bin.ts'), ...vx],
        env: { ...process.env, VX_DEBUG_DUMPABLE: '1' },
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      expect(`${prime.exitCode}\n${prime.stderr.toString()}`).toStartWith('0\n')
      const calls = await trace(
        dir,
        `
        process.chdir(${JSON.stringify(root)})
        process.argv.splice(2, Infinity, ...${JSON.stringify(vx)})
        await import('$SRC/bin.ts')
        `,
      )
      // The run's stat of it (`statOf`: the files token and the listing's
      // existence check), then the hash's own, taken once for all three
      // keys. Taken per task and per declaration, it was seven.
      expect(on(calls, path.join(root, 'shared', 'a.txt')).filter((c) => c === 'lstat')).toEqual([
        'lstat',
        'lstat',
      ])
    },
    TIMEOUT,
  )

  it(
    'a miss with no index OID to trust: its key folds the digests it described, no second hash',
    async () => {
      const root = await makeWorkspace({ dir, git: false })
      await writeFile(path.join(root, '.gitattributes'), '* ident\n')
      const proj = await addProject(root, 'p', {
        config: `export default { tasks: { build: {
          exec: { command: 'mkdir -p dist && cp src/a.txt dist/' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
        } } }\n`,
        files: { 'src/a.txt': 'a' },
      })
      const lock = Bun.spawnSync({
        cmd: [process.execPath, path.join(SRC, 'bin.ts'), 'lock'],
        cwd: root,
        stderr: 'pipe',
      })
      expect(`${lock.exitCode}\n${lock.stderr.toString()}`).toBe('0\n')
      gitInitCommit(root)
      const calls = await trace(
        dir,
        `
        process.chdir(${JSON.stringify(root)})
        process.argv.splice(2, Infinity, 'run', 'build', '--all')
        await import('$SRC/bin.ts')
        `,
      )
      // The run's (the files token), the describe the key and the miss share
      // (`keyOrDescribe`), and the re-check after the command. The key
      // folded after describe hashed every input again: five; a key derived
      // apart from the miss's describe: four.
      expect(on(calls, path.join(proj, 'src', 'a.txt')).filter((c) => c === 'lstat')).toEqual([
        'lstat',
        'lstat',
        'lstat',
      ])
    },
    TIMEOUT,
  )

  it(
    'a hit on an inline artifact asks the file system nothing about it; a file hit stats it once',
    async () => {
      const cacheDir = path.join(dir, 'hits', 'cache')
      const proj = path.join(dir, 'hits', 'p')
      await mkdir(proj, { recursive: true })
      const cache = new Cache(cacheDir)
      const save = async (hash: string, body: Uint8Array | string): Promise<void> => {
        await writeFile(path.join(proj, `${hash}.txt`), body)
        await cache.save({
          hash,
          projectDir: proj,
          outputFiles: [path.join(proj, `${hash}.txt`)],
          entry: { taskId: 'p#build', command: 'c', durationMs: 1, stdout: '' },
        })
      }
      try {
        await save('00000000000000a1', 'small')
        await save('00000000000000a2', 'many')
        // Incompressible and past INLINE_MAX: a file.
        await save('00000000000000f1', crypto.getRandomValues(new Uint8Array(48 * 1024)))
        expect(['00000000000000a1', '00000000000000f1'].map((h) => isInline(cache, h))).toEqual([
          true,
          false,
        ])
      } finally {
        cache.close()
      }
      const calls = await trace(
        dir,
        `
        import { Cache } from '$SRC/cache/index.js'
        const cache = new Cache(${JSON.stringify(cacheDir)})
        if ((await cache.get('00000000000000a1')) === null) throw new Error('no hit')
        if ((await cache.getMany(['00000000000000a2'])).size !== 1) throw new Error('no hit')
        if ((await cache.get('00000000000000f1')) === null) throw new Error('no hit')
        if ((await cache.has('00000000000000a1')) !== 'local') throw new Error('no hit')
        cache.close()
        `,
      )
      expect(
        ['00000000000000a1', '00000000000000a2', '00000000000000f1'].flatMap((h) => [
          on(calls, path.join(cacheDir, `${h}.tar.zst`)),
          on(calls, path.join(cacheDir, `${h}.tree`)),
        ]),
      ).toEqual([[], [], [], [], [], ['stat']])
    },
    TIMEOUT,
  )

  it(
    'a tree hit restored: its tree asked twice, its project and staging directories once each',
    async () => {
      const root = path.join(dir, 'tree-hit')
      const cacheDir = path.join(root, '.vx', 'cache')
      const proj = path.join(root, 'p')
      const hash = '00000000000000e1'
      await mkdir(path.join(proj, 'dist'), { recursive: true })
      const seed = new Cache(cacheDir)
      try {
        // Incompressible and past INLINE_MAX: a tree.
        await writeFile(
          path.join(proj, 'dist', 'blob.bin'),
          crypto.getRandomValues(new Uint8Array(48 * 1024)),
        )
        await seed.save({
          hash,
          projectDir: proj,
          outputFiles: [path.join(proj, 'dist', 'blob.bin')],
          entry: { taskId: 'p#build', command: 'c', durationMs: 1, stdout: '' },
        })
        expect(isInline(seed, hash)).toBe(false)
      } finally {
        seed.close()
      }
      await rm(path.join(proj, 'dist'), { recursive: true })
      const calls = await trace(
        dir,
        `
        import { Cache } from '$SRC/cache/index.js'
        const cache = new Cache(${JSON.stringify(cacheDir)})
        if ((await cache.getMany([${JSON.stringify(hash)}])).size !== 1) throw new Error('no hit')
        // Twice: the staging directory is made by the first restore and
        // only stat'ed by the next.
        await cache.restoreOutputs(${JSON.stringify(hash)}, ${JSON.stringify(proj)}, ${JSON.stringify(root)})
        await (await import('node:fs/promises')).rm(${JSON.stringify(path.join(proj, 'dist'))}, { recursive: true })
        await cache.restoreOutputs(${JSON.stringify(hash)}, ${JSON.stringify(proj)}, ${JSON.stringify(root)})
        cache.close()
        `,
      )
      const tree = path.join(cacheDir, `${hash}.tree`)
      const own = calls.find((c) => path.dirname(c.path) === path.join(root, '.vx', 'tmp'))
      // The probe's stat, then per restore the lstat that finds it and the
      // one after the copy that proves it was not swapped.
      expect(on(calls, tree)).toEqual(['stat', 'lstat', 'lstat', 'lstat', 'lstat'])
      expect(on(calls, proj)).toEqual(['stat', 'stat'])
      // The first restore makes it and stats it; the second only stats it.
      expect(on(calls, own?.path ?? '').filter((c) => c !== 'mkdir')).toEqual(['stat', 'stat'])
    },
    TIMEOUT,
  )

  it(
    'git is looked up once per process, not once per spawn',
    async () => {
      const repo = path.join(dir, 'repo')
      await mkdir(repo)
      gitIn(repo)('init', '-q')
      const spawns = (n: number): string => `
        import { runGitLsFiles } from '$SRC/cache/git-inputs.js'
        for (let i = 0; i < ${n}; i++) runGitLsFiles(${JSON.stringify(repo)})
      `
      const one = lookups(await trace(dir, spawns(1)), 'git')
      const three = lookups(await trace(dir, spawns(3)), 'git')
      expect(one).toBeGreaterThan(0)
      expect(three).toBe(one)
    },
    TIMEOUT,
  )

  it(
    "a chain's bottom input: stat-ed a few times a run, not once per task above it",
    async () => {
      const depth = 12
      const names = Array.from({ length: depth }, (_, i) => `p${i}`)
      const root = await makeWorkspace({
        dir,
        git: false,
        edges: Object.fromEntries(names.slice(1).map((n, i) => [n, [names[i]!]])),
      })
      for (const name of names) {
        await addProject(root, name, {
          config: `export default { tasks: { build: {
            exec: { command: 'mkdir -p dist && cp src/a.txt dist/' }, dependsOn: ['^build'],
            inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
          } } }\n`,
          files: { 'src/a.txt': name },
        })
      }
      const lock = Bun.spawnSync({
        cmd: [process.execPath, path.join(SRC, 'bin.ts'), 'lock'],
        cwd: root,
        stderr: 'pipe',
      })
      expect(`${lock.exitCode}\n${lock.stderr.toString()}`).toBe('0\n')
      gitInitCommit(root)
      const calls = await trace(
        dir,
        `
        process.chdir(${JSON.stringify(root)})
        process.argv.splice(2, Infinity, 'run', 'build', '--all')
        await import('$SRC/bin.ts')
        `,
      )
      const stats = on(calls, path.join(root, 'packages', 'p0', 'src', 'a.txt')).filter(
        (c) => c === 'lstat' || c === 'stat',
      )
      // Its own re-check, the first save above it, and the sweep once the
      // graph is done: 3. When every save above it asked again: 12.
      expect(stats.length).toBeLessThan(depth / 2)
    },
    TIMEOUT,
  )

  it(
    "a look at a task's process tree reads that tree, not every process on the machine",
    async () => {
      const calls = await trace(
        dir,
        `
        import { sampleTrees } from '$SRC/exec/index.ts'
        const strangers = Array.from({ length: 30 }, () => Bun.spawn(['sleep', '3']))
        const task = Bun.spawn(['sh', '-c', 'sleep 3 & wait'])
        await Bun.sleep(300)
        for (let i = 0; i < 4; i++) {
          const seen = await sampleTrees([task.pid])
          if (seen.get(task.pid) === undefined) throw new Error('no look at the task')
        }
        for (const p of [...strangers, task]) p.kill('SIGKILL')
        `,
      )
      const stats = calls.filter((c) => /^\/proc\/\d+\/stat$/.test(c.path))
      // Two processes, four looks: 8. Every process on the machine each
      // look: 4 x (the 32 here and the machine's own).
      expect(stats.length).toBeLessThanOrEqual(8)
    },
    TIMEOUT,
  )
  it(
    "judging a task's write records: each path resolved once",
    async () => {
      const root = path.join(dir, 'records')
      await mkdir(path.join(root, 'out'), { recursive: true })
      // 300 records on three files, one in a directory that is gone: a
      // missing path is resolved through each of its parents.
      const records = Array.from({ length: 300 }, (_, i) =>
        i % 3 === 2 ? `deny mkdir ${root}/gone/a/b` : `deny openat ${root}/out/f${i % 3}.txt`,
      )
      const calls = await trace(
        dir,
        `
        import { refusedWrites } from '$SANDBOX/violations.js'
        const v = refusedWrites(${JSON.stringify(records)}, [${JSON.stringify(path.join(root, 'out'))}])
        if (v.length !== 1) throw new Error(JSON.stringify(v))
        `,
      )
      const asked = calls.filter((c) => c.path.startsWith(root) && c.name !== 'execve')
      expect(asked.length).toBeLessThanOrEqual(10)
    },
    TIMEOUT,
  )

  it(
    "a sandbox fix: each violation's path stat'd once",
    async () => {
      const project = path.join(dir, 'fix', 'p')
      await mkdir(path.join(project, 'public'), { recursive: true })
      // 300 probes on three paths (a directory, a file, one gone), as a
      // task's violations repeat a path per syscall: each was stat'd twice.
      await writeFile(path.join(project, 'f'), '')
      const paths = ['public', 'f', 'gone'].map((p) => path.join(project, p))
      const vs = Array.from({ length: 300 }, (_, i) => paths[i % 3]).map((p) => ({
        line: `deny access ${p}`,
        target: p,
        path: p,
        ignorable: ['read', 'write'],
      }))
      const calls = await trace(
        dir,
        `
        import { sandboxFix } from '$SANDBOX/fix.js'
        const vs = ${JSON.stringify(vs)}.map((v) => ({ ...v, timestamp: new Date() }))
        const f = sandboxFix(vs, ${JSON.stringify(project)}, ${JSON.stringify(path.dirname(project))}, undefined, { files: ['f'] }, [], { files: [] })
        if (f?.write.length !== 1 || f.read.length === 0) throw new Error(JSON.stringify(f))
        `,
      )
      const asked = calls.filter((c) => c.path.startsWith(project + '/') && c.name !== 'execve')
      expect(asked.length).toBeLessThanOrEqual(10)
    },
    TIMEOUT,
  )

  it(
    'a sandboxed task looks at each output it may read a few times, and never inside one',
    async () => {
      const root = await makeWorkspace({ dir, prefix: 'behind-groups-' })
      const names = Array.from({ length: 20 }, (_, i) => `p${i}`)
      for (const [i, name] of names.entries()) {
        await addProject(root, name, {
          config: `export default { tasks: {
            build: {
              exec: { command: 'mkdir -p dist/in && cp src/a.txt dist/in/',
                sandbox: { allow: { read: ['src'], write: ['dist'] } } },
              inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
            },
            all: { dependsOn: ['build'${i === 0 ? '' : `, 'p${i - 1}#all'`}] },
          } }\n`,
          files: { 'src/a.txt': name },
        })
      }
      await addProject(root, 'app', {
        config: `export default { tasks: { t: {
          exec: { command: 'cat src/a.txt ../*/dist/in/a.txt', sandbox: { allow: { read: ['src'] } } },
          dependsOn: ['p19#all'], inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true,
        } } }\n`,
        files: { 'src/a.txt': 'app' },
      })
      gitInitCommit(root)
      for (const args of [['lock'], ['run', 'all', '--all']]) {
        const p = Bun.spawnSync({
          cmd: [process.execPath, path.join(SRC, 'bin.ts'), ...args],
          cwd: root,
          env: process.env,
          stderr: 'pipe',
        })
        expect(`${p.exitCode}\n${p.stderr.toString()}`).toStartWith('0\n')
      }
      const calls = await trace(
        dir,
        `
        process.chdir(${JSON.stringify(root)})
        process.argv.splice(2, Infinity, 'run', 'app#t')
        await import('$SRC/bin.ts')
        `,
      )
      // Ten of them, clear of the nearest three (15 looks each).
      const looks = names.slice(0, 10).map((n) => path.join(root, 'packages', n, 'dist'))
      const most = Math.max(...looks.map((p) => on(calls, p).length))
      // 8, and one before the save and one at the run's end: whether a file came
      // beside its own meanwhile (`outputsAdded`). Each reader of the request
      // resolving every path for itself: 17 and those.
      expect(most).toBeGreaterThan(0)
      expect(most).toBeLessThanOrEqual(12)
      expect(
        looks.flatMap((p) => on(calls, path.join(p, 'in'))).filter((c) => c === 'openat'),
      ).toEqual([])
    },
    TIMEOUT,
  )

  it(
    'a restore of files git holds none of asks nothing of a save over them, nor for killed runs',
    async () => {
      const root = await makeWorkspace({ dir, prefix: 'plain-hit-' })
      const names = ['p0', 'p1', 'p2']
      for (const name of names)
        await addProject(root, name, {
          config: `export default { tasks: { build: {
            exec: { command: 'mkdir -p dist && cp src/* dist/' },
            inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
          } } }\n`,
          files: { 'src/a.txt': name, 'src/b.txt': name },
        })
      await writeFile(path.join(root, '.gitignore'), 'dist\n.vx/cache\n')
      gitInitCommit(root)
      const vx = (...args: string[]): void => {
        const p = Bun.spawnSync({
          cmd: [process.execPath, path.join(SRC, 'bin.ts'), ...args],
          cwd: root,
          env: process.env,
          stderr: 'pipe',
        })
        expect(`${p.exitCode}\n${p.stderr.toString()}`).toStartWith('0\n')
      }
      vx('lock')
      vx('run', 'build', '--all')
      for (const n of names)
        await rm(path.join(root, 'packages', n, 'dist'), { recursive: true, force: true })
      const calls = await trace(
        dir,
        `
        process.chdir(${JSON.stringify(root)})
        process.argv.splice(2, Infinity, 'run', 'build', '--all')
        await import('$SRC/bin.ts')
        `,
      )
      for (const n of names)
        for (const f of ['a.txt', 'b.txt']) {
          const file = path.join(root, 'packages', n, 'dist', f)
          // The stamp's own.
          expect(on(calls, file)).toEqual(['lstat'])
          expect(await readFile(file, 'utf8')).toBe(n)
        }
      expect(calls.filter((c) => c.path.endsWith('/committed/running'))).toEqual([])
    },
    TIMEOUT,
  )

  it(
    'a page of a folder two steps fill, one of them uncached: the notes after its command look once',
    async () => {
      const root = await makeWorkspace({ dir, prefix: 'shared-dist-', workspaceFile: false })
      await writeFile(
        path.join(root, '.vx/workspace.mjs'),
        'export default { plugins: [], run: { rules: { exclusiveOutputs: false } } }',
      )
      const step = (command: string, more: string): string => `{ exec: { command: '${command}' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, ${more} }`
      const types = 'for f in a b; do [ -e dist/$f.d ] || cp src/$f dist/$f.d; done'
      const proj = await addProject(root, 'p', {
        config: `export default { tasks: {
          js: ${step('mkdir -p dist; cp src/* dist/', 'cache: true')},
          types: ${step(types, "dependsOn: ['js']")},
        } }\n`,
        files: { 'src/a': 'a', 'src/b': 'b' },
      })
      await writeFile(path.join(root, '.gitignore'), 'dist\n.vx/cache\n')
      gitInitCommit(root)
      const script = `
        process.chdir(${JSON.stringify(root)})
        process.argv.splice(2, Infinity, 'run', 'types', '--all')
        await import('$SRC/bin.ts')
      `
      await trace(dir, script.replace("'run', 'types', '--all'", "'lock'"))
      await trace(dir, script)
      const calls = await trace(dir, script)
      // Before the command a listing and a stamp of each page; after it one of each for all
      // notes, which took eight more; then what the run keeps of an unsaved task's outputs.
      for (const f of ['a.d', 'b.d']) {
        const looks = on(calls, path.join(proj, 'dist', f)).filter((c) => c === 'lstat')
        expect(looks.length).toBeLessThanOrEqual(9)
      }
    },
    TIMEOUT,
  )

  // The first took 33, the other 34.
  it.each([
    ['fills', '', 'js', 'b', 19],
    [
      'fills, one renames',
      `mv: ${JSON.stringify({
        exec: { command: 'for f in dist/?; do [ ! -e $f ] || mv $f $f.m; done' },
        inputs: { files: ['src/**'] },
        outputs: { files: ['dist/**'] },
        dependsOn: ['js'],
      })},`,
      'mv',
      'b.m',
      28,
    ],
  ])(
    'a page of a folder an uncached step %s and a cached one stamps: an edit elsewhere looks at it few times',
    async (_, between, before, page, most) => {
      const root = await makeWorkspace({ dir, prefix: 'stamped-dist-', workspaceFile: false })
      await writeFile(
        path.join(root, '.vx/workspace.mjs'),
        'export default { plugins: [], run: { rules: { exclusiveOutputs: false } } }',
      )
      const step = (command: string, more: string): string => `{ exec: { command: '${command}' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, ${more} }`
      const compile =
        'mkdir -p dist rec; for f in a b; do cmp -s src/$f rec/$f || cp src/$f dist/; cp src/$f rec/; done'
      const stamp = 'for f in dist/*; do grep -q banner $f || echo banner >> $f; done'
      const proj = await addProject(root, 'p', {
        config: `export default { tasks: {
          js: ${step(compile, 'cache: false')}, ${between}
          ban: ${step(stamp, `dependsOn: ['${before}'], cache: true`)},
        } }\n`,
        files: { 'src/a': 'a\n', 'src/b': 'b\n' },
      })
      await writeFile(path.join(root, '.gitignore'), 'dist\nrec\n.vx/cache\n')
      gitInitCommit(root)
      const script = `
        process.chdir(${JSON.stringify(root)})
        process.argv.splice(2, Infinity, 'run', 'ban', '--all')
        await import('$SRC/bin.ts')
      `
      await trace(dir, script.replace("'run', 'ban', '--all'", "'lock'"))
      await trace(dir, script)
      await writeFile(path.join(proj, 'src/a'), 'a1\n')
      await trace(dir, script)
      await writeFile(path.join(proj, 'src/a'), 'a2\n')
      const calls = on(await trace(dir, script), path.join(proj, 'dist', page))
      expect(await readFile(path.join(proj, 'dist', page), 'utf8')).toBe('b\nbanner\n')
      // Two reads of the bytes went: its size or its date tells. The save's one stays.
      expect(calls.filter((c) => c === 'lstat').length).toBeLessThanOrEqual(most)
      expect(calls.filter((c) => c === 'openat').length).toBeLessThanOrEqual(1)
    },
    TIMEOUT,
  )
})
