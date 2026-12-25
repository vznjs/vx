// `rm -rf dist && tsc` under `write: ['dist/']` (X-90). On Linux the grant
// is a bind mount, which the task can empty but not remove: rm failed with
// "Read-only file system". vx says nothing of the tool's words: the grant
// is documented as a mount the task empties.

import * as fs from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { atOrUnder } from '../src/sandbox/index.js'
import { initSandbox, resetSandbox } from '@vzn/vx-sandbox/testing'
import { resolveSandboxConfig } from '@vzn/vx-sandbox/testing'
import { stagedOutputs } from '@vzn/vx-sandbox/testing'
import { runSandboxed } from '@vzn/vx-sandbox/testing'
import { removedMounts } from '@vzn/vx-sandbox/testing'
import { taskTmpRoot } from '@vzn/vx-sandbox/testing'
import { sweepStaging } from '../src/cache/index.js'
import { run as runVx } from './helpers/orchestrator.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { SANDBOX_SRC } from './helpers/core-index.js'

const available = await sandboxAvailable('sandbox grant removal test')
describe.skipIf(!available || process.platform !== 'linux')('removing a write grant', () => {
  let dir = ''
  beforeEach(async () => {
    dir = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-grant-rm-')))
    await mkdir(path.join(dir, 'dist'))
    await writeFile(path.join(dir, 'dist', 'old.js'), 'old')
    await initSandbox()
  })
  afterEach(async () => {
    await resetSandbox()
    await rm(dir, { recursive: true, force: true })
  })

  const run = (command: string) =>
    runSandboxed({
      command,
      cwd: dir,
      env: process.env,
      baseAllowRead: [dir],
      baseDenyRead: [],
      reportWithin: dir,
      reportLinked: [],
      config: resolveSandboxConfig({ allow: { read: ['.'], write: ['dist/'] } }, dir),
    })
  const hints = (r: Awaited<ReturnType<typeof run>>) =>
    r.violations.filter((v) => v.hint === true).map((v) => v.line)

  // The grant is a mount: emptied, never removed. What the task says of
  // that is its own; vx reads none of it.
  it.each([
    ['rm -rf dist && echo new > dist/new.js'],
    [`node -e "require('fs').rmSync('dist', { recursive: true, force: true })"`],
    [`node -e "require('fs').rmSync(require('path').resolve('dist'), { recursive: true })"`],
  ])(
    'a removal of the grant fails: %s',
    async (command) => {
      const r = await run(command)
      expect(r.exitCode).toBe(1)
    },
    30_000,
  )

  it('emptying the grant works and the recreate lands in it', async () => {
    const r = await run('rm -rf dist/* && echo new > dist/new.js')
    expect([r.exitCode, hints(r), readdirSync(path.join(dir, 'dist'))]).toEqual([0, [], ['new.js']])
  }, 30_000)
})

// A deny or mask inside a directory is a mount that moves with it: staged,
// the task could move the protected tree aside, rebuild it, and the restore
// would land that on the host (security review, 2026-11-23).
describe.skipIf(process.platform !== 'linux')('staging an output directory', () => {
  let dir = ''
  beforeEach(async () => {
    dir = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-stage-')))
    await mkdir(path.join(dir, '.vx'))
    await mkdir(path.join(dir, 'app', 'dist'), { recursive: true })
    await writeFile(path.join(dir, 'app', 'dist', '.mcp.json'), '{}')
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))
  const dist = () => path.join(dir, 'app', 'dist')
  const stage = (extra: string, committed?: ReadonlyMap<string, undefined>, shared = false) =>
    stagedOutputs(`bwrap --tmpfs ${dir} --bind ${dist()} ${dist()}${extra} -- sh`, {
      cwd: path.join(dir, 'app'),
      allowRead: [],
      allowWrite: [dist()],
      granted: [dist()],
      owned: [dist()],
      committed,
      shared,
      tag: '0123456789abcdef',
    })

  // A disk that keeps whole seconds dates the task's write as it dated the copy laid for it.
  it('brings back what a task wrote in the second its copy was laid', () => {
    for (const f of ['page', 'run.sh', 'left']) writeFileSync(path.join(dist(), f), 'before')
    const real = fs.lstatSync
    const second = Math.floor(Date.now() / 1000) * 1000
    const lstat = spyOn(fs, 'lstatSync').mockImplementation(((
      p: fs.PathLike,
      o?: fs.StatOptions,
    ) => {
      const st = real(p, o as never) as fs.Stats | undefined
      return st === undefined ? st : Object.assign(st, { ctimeMs: second, mtimeMs: second })
    }) as typeof fs.lstatSync)
    try {
      const s = stage('', undefined, true)!
      const staged = path.join(/ --bind (\S+) /.exec(s.wrapped)![1]!, 'dist')
      writeFileSync(path.join(staged, 'page'), 'by the task')
      chmodSync(path.join(staged, 'run.sh'), 0o755)
      // A save beside the task, in a file it left alone.
      writeFileSync(path.join(dist(), 'left'), 'by hand')
      s.restore()
    } finally {
      lstat.mockRestore()
    }
    expect(readFileSync(path.join(dist(), 'page'), 'utf8')).toBe('by the task')
    expect(statSync(path.join(dist(), 'run.sh')).mode & 0o777).toBe(0o755)
    expect(readFileSync(path.join(dist(), 'left'), 'utf8')).toBe('by hand')
  })

  // A leftover this user cannot remove (another user's, from a killed
  // `sudo vx run`) failed every run before it began.
  it.skipIf(process.getuid?.() === 0)(
    "a stage this user cannot remove leaves the run's sweep",
    () => {
      const dead = Bun.spawnSync(['true']).pid
      const stage = path.join(dir, '.vx', 'tmp', `${dead.toString(36)}-0123456789abcdef`)
      mkdirSync(path.join(stage, 'dist'), { recursive: true })
      writeFileSync(path.join(stage, 'dist', 'a.js'), 'a')
      chmodSync(path.join(dir, '.vx', 'tmp'), 0o555)
      try {
        expect(() => sweepStaging(dir)).not.toThrow()
      } finally {
        chmodSync(path.join(dir, '.vx', 'tmp'), 0o755)
      }
    },
  )

  // Mounts for the two tests below need a user namespace.
  const userns =
    process.platform === 'linux' &&
    Bun.which('unshare') !== null &&
    Bun.spawnSync(['unshare', '-rm', 'true']).exitCode === 0

  // A volume mounted over `dist` cannot be renamed aside: staged, every
  // restore failed, where the task only wrote into it. It stays a mount.
  it.skipIf(!userns)('leaves a mount point unstaged', () => {
    const script =
      `const { stagedOutputs } = await import(${JSON.stringify(path.join(SANDBOX_SRC, 'binds.ts'))});` +
      `const s = stagedOutputs(${JSON.stringify(`bwrap --tmpfs ${dir} --bind ${dist()} ${dist()} -- sh`)}, ` +
      `{ cwd: ${JSON.stringify(path.join(dir, 'app'))}, allowRead: [], allowWrite: [${JSON.stringify(dist())}], ` +
      `granted: [${JSON.stringify(dist())}], owned: [${JSON.stringify(dist())}], tag: '0123456789abcdef' });` +
      `console.log(s === undefined ? 'unstaged' : 'staged')`
    const r = Bun.spawnSync([
      'unshare',
      '-rm',
      'sh',
      '-c',
      `mount -t tmpfs t "$0" && exec "$1" -e "$2"`,
      dist(),
      process.execPath,
      script,
    ])
    expect(r.stdout.toString().trim()).toBe('unstaged')
  })

  // A bind or a Docker volume on the checkout's own disk has its device:
  // only the mount table tells it is one, and staged, every restore failed.
  // One under the folder moves aside with it as well.
  const stagedUnder = (mount: string): string => {
    const other = path.join(dir, 'other')
    mkdirSync(other)
    mkdirSync(path.join(dist(), 'assets'))
    const script =
      `const { stagedOutputs } = await import(${JSON.stringify(path.join(SANDBOX_SRC, 'binds.ts'))});` +
      `const s = stagedOutputs(${JSON.stringify(`bwrap --tmpfs ${dir} --bind ${dist()} ${dist()} -- sh`)}, ` +
      `{ cwd: ${JSON.stringify(path.join(dir, 'app'))}, allowRead: [], allowWrite: [${JSON.stringify(dist())}], ` +
      `granted: [${JSON.stringify(dist())}], owned: [${JSON.stringify(dist())}], tag: '0123456789abcdef' });` +
      `console.log(s === undefined ? 'unstaged' : 'staged')`
    const r = Bun.spawnSync([
      'unshare',
      '-rm',
      'sh',
      '-c',
      `${mount} exec "$1" -e "$2"`,
      dist(),
      process.execPath,
      script,
      other,
    ])
    return r.stdout.toString().trim()
  }
  it.skipIf(!userns)('stages the folder where nothing is mounted (control)', () => {
    expect(stagedUnder('')).toBe('staged')
  })
  it.skipIf(!userns)('leaves a same-filesystem bind over the folder unstaged', () => {
    expect(stagedUnder('mount --bind "$3" "$0" &&')).toBe('unstaged')
  })
  it.skipIf(!userns)('leaves a folder with a bind inside it unstaged', () => {
    expect(stagedUnder('mount --bind "$3" "$0/assets" &&')).toBe('unstaged')
  })

  it.skipIf(!userns)('leaves a folder in a mounted parent unstaged', () => {
    // Empty, it links nothing that would refuse to cross.
    rmSync(path.join(dist(), '.mcp.json'))
    const app = path.join(dir, 'app')
    expect(stagedUnder(`mount --bind ${app} ${app} &&`)).toBe('unstaged')
  })

  // overlayfs moves no directory a lower layer holds (EXDEV): in a
  // container whose image built `dist` in an earlier layer, every sandboxed
  // run failed putting the task's output back.
  it.skipIf(!userns)("puts the task's output over a lower overlay layer's directory", () => {
    const lower = path.join(dir, 'lower')
    for (const d of ['upper', 'work', 'm']) mkdirSync(path.join(dir, d))
    mkdirSync(path.join(lower, 'app', 'dist'), { recursive: true })
    mkdirSync(path.join(lower, '.vx'))
    writeFileSync(path.join(lower, 'app', 'dist', 'old.js'), 'old')
    const m = path.join(dir, 'm')
    const mdist = path.join(m, 'app', 'dist')
    const binds = JSON.stringify(path.join(SANDBOX_SRC, 'binds.ts'))
    const script = `
      const { stagedOutputs } = await import(${binds})
      const fs = await import('node:fs')
      const s = stagedOutputs(${JSON.stringify(`bwrap --tmpfs ${m} --bind ${mdist} ${mdist} -- sh`)}, {
        cwd: ${JSON.stringify(path.join(m, 'app'))}, allowRead: [], allowWrite: [${JSON.stringify(mdist)}],
        granted: [${JSON.stringify(mdist)}], owned: [${JSON.stringify(mdist)}], tag: '0123456789abcdef' })
      const stage = / --bind (\\S+) /.exec(s.wrapped)[1]
      fs.rmSync(stage + '/dist', { recursive: true })
      fs.mkdirSync(stage + '/dist')
      fs.writeFileSync(stage + '/dist/new.js', 'new')
      s.restore()
      console.log(JSON.stringify(fs.readdirSync(${JSON.stringify(mdist)})))`
    const r = Bun.spawnSync([
      'unshare',
      '-rm',
      'sh',
      '-c',
      'mount -t overlay o -o "userxattr,lowerdir=$0,upperdir=$1,workdir=$2" "$3" && exec "$4" -e "$5"',
      lower,
      path.join(dir, 'upper'),
      path.join(dir, 'work'),
      m,
      process.execPath,
      script,
    ])
    // The kernel leaves overlay's work/work at mode 0: a non-root clean-up fails on it.
    chmodSync(path.join(dir, 'work', 'work'), 0o700)
    expect([r.stdout.toString().trim(), r.stderr.toString().includes('could not put')]).toEqual([
      '["new.js"]',
      false,
    ])
  })

  it('stages a directory the line names only in its own write bind', () => {
    const s = stage('')
    expect(s?.wrapped).toContain(`--bind ${dir}/.vx/tmp/`)
    expect(s?.wrapped).not.toContain(`--bind ${dist()} ${dist()}`)
    s?.restore()
    expect(readdirSync(dist())).toEqual(['.mcp.json'])
  })

  // The stage made each directory afresh at the umask's mode: a restore
  // turned a 0700 `dist/bin` 0755 on the host, and the next save kept it.
  it("keeps each staged directory's mode", () => {
    mkdirSync(path.join(dist(), 'bin'))
    chmodSync(path.join(dist(), 'bin'), 0o700)
    chmodSync(dist(), 0o750)
    const s = stage('')
    expect(s).toBeDefined()
    s!.restore()
    expect(statSync(path.join(dist(), 'bin')).mode & 0o777).toBe(0o700)
    expect(statSync(dist()).mode & 0o777).toBe(0o750)
  })

  const staged = (s: { wrapped: string }) =>
    path.join(/ --bind (\S+) /.exec(s.wrapped)![1]!, 'dist')

  // A server that stands in `dist`, or watches it, held the old, deleted
  // folder once a rename put the task's in its place.
  it("the host's directory stays the one it was, and so do its folders", () => {
    mkdirSync(path.join(dist(), 'sub'))
    writeFileSync(path.join(dist(), 'sub', 'gone.js'), 'old')
    const ids = () => [dist(), path.join(dist(), 'sub')].map((d) => statSync(d).ino)
    const before = ids()
    const s = stage('')!
    const made = path.join(staged(s), 'sub')
    rmSync(path.join(made, 'gone.js'))
    writeFileSync(path.join(made, 'new.js'), 'new')
    s.restore()
    expect(ids()).toEqual(before)
    expect(readdirSync(path.join(dist(), 'sub'))).toEqual(['new.js'])
  })

  // `git pull` in a docs folder during its build brought pages that were
  // gone, or old again, when the build ended: the folder was made to hold
  // what the task's copy held.
  const tree = (d: string): Record<string, string> =>
    Object.fromEntries(
      (readdirSync(d, { recursive: true }) as string[])
        .filter((f) => !lstatSync(path.join(d, f)).isDirectory())
        .sort()
        .map((f) => {
          const at = path.join(d, f)
          return [f, lstatSync(at).isSymbolicLink() ? readlinkSync(at) : readFileSync(at, 'utf8')]
        }),
    )
  // As git and most editors write: a new file in the old one's place.
  const put = (at: string, text: string) => {
    mkdirSync(path.dirname(at), { recursive: true })
    writeFileSync(`${at}~`, text)
    renameSync(`${at}~`, at)
  }
  const relink = (at: string, to: string) => {
    rmSync(at)
    symlinkSync(to, at)
  }
  const old = { 'api.md': 'old', 'guide/a.md': 'a', 'guide/b.md': 'b', latest: 'v1' }
  const laidOut = (committed: string[] = []) => {
    rmSync(path.join(dist(), '.mcp.json'))
    for (const f of ['api.md', 'guide/a.md', 'guide/b.md'] as const)
      put(path.join(dist(), f), old[f])
    symlinkSync(old.latest, path.join(dist(), 'latest'))
    return stage('', new Map(committed.map((f) => [path.join(dist(), f), undefined])))!
  }
  type Edit = (d: string) => void
  it.each<[string, Edit, Edit, Record<string, string>]>([
    [
      'a page changed',
      (d) => put(`${d}/guide/a.md`, 'pulled'),
      () => {},
      { 'guide/a.md': 'pulled' },
    ],
    ['a page added', (d) => put(`${d}/guide/new/c.md`, 'c'), () => {}, { 'guide/new/c.md': 'c' }],
    ['a link changed', (d) => relink(`${d}/latest`, 'v2'), () => {}, { latest: 'v2' }],
    ['a page removed', (d) => rmSync(`${d}/guide/a.md`), () => {}, { 'guide/a.md': '' }],
    [
      'a folder removed',
      (d) => rmSync(`${d}/guide`, { recursive: true }),
      () => {},
      { 'guide/a.md': '', 'guide/b.md': '' },
    ],
    [
      'a folder where a page was',
      (d) => (rmSync(`${d}/guide/a.md`), put(`${d}/guide/a.md/index.md`, 'i')),
      () => {},
      { 'guide/a.md': '', 'guide/a.md/index.md': 'i' },
    ],
    [
      'a page where a folder was',
      (d) => (rmSync(`${d}/guide`, { recursive: true }), put(`${d}/guide`, 'g')),
      () => {},
      { 'guide/a.md': '', 'guide/b.md': '', guide: 'g' },
    ],
    [
      'a page the task rebuilt',
      (d) => put(`${d}/guide/a.md`, 'pulled'),
      (d) => put(`${d}/guide/a.md`, 'built'),
      { 'guide/a.md': 'built' },
    ],
    [
      'a page the task wrote in place',
      (d) => put(`${d}/guide/a.md`, 'pulled'),
      (d) => writeFileSync(`${d}/guide/a.md`, 'built'),
      { 'guide/a.md': 'built' },
    ],
    [
      'a folder removed that the task wrote in',
      (d) => rmSync(`${d}/guide`, { recursive: true }),
      (d) => put(`${d}/guide/new.md`, 'built'),
      { 'guide/a.md': '', 'guide/b.md': '', 'guide/new.md': 'built' },
    ],
    [
      'pages added and changed in a folder the task removed',
      (d) => (put(`${d}/guide/a.md`, 'pulled'), put(`${d}/guide/c.md`, 'c')),
      (d) => rmSync(`${d}/guide`, { recursive: true }),
      { 'guide/a.md': 'pulled', 'guide/b.md': '', 'guide/c.md': 'c' },
    ],
    [
      'a page added while the task cleaned and rebuilt all',
      (d) => put(`${d}/guide/c.md`, 'c'),
      (d) => (rmSync(d, { recursive: true }), put(`${d}/api.md`, 'built')),
      { 'api.md': 'built', 'guide/a.md': '', 'guide/b.md': '', 'guide/c.md': 'c', latest: '' },
    ],
    [
      'a page added while the task removed all',
      (d) => put(`${d}/c.md`, 'c'),
      (d) => rmSync(d, { recursive: true }),
      { 'api.md': '', 'c.md': 'c', 'guide/a.md': '', 'guide/b.md': '', latest: '' },
    ],
    [
      'the folder removed, and the task left it alone',
      (d) => rmSync(d, { recursive: true }),
      () => {},
      { 'api.md': '', 'guide/a.md': '', 'guide/b.md': '', latest: '' },
    ],
  ])('keeps what changed in the folder meanwhile: %s', (_, host, task, now) => {
    const s = laidOut()
    host(dist())
    task(staged(s))
    const theirs = s.restore()
    // What it says others added is what no save may take for the task's.
    const added = (f: string) => theirs.some((t) => atOrUnder(path.join(dist(), f), t))
    const page = (f: string) => existsSync(dist()) && f in tree(dist())
    for (const f of ['c.md', 'guide/c.md', 'guide/new/c.md'].filter(page))
      expect(added(f)).toBe(true)
    for (const f of ['api.md', 'guide/new.md'].filter(page)) expect(added(f)).toBe(false)
    const want = Object.entries({ ...old, ...now }).filter(([, text]) => text !== '')
    expect(existsSync(dist()) ? tree(dist()) : {}).toEqual(Object.fromEntries(want))
  })

  // A README half by hand: the colleague's line went from the disk, and the
  // next `git commit -a` took it out for everyone.
  it.each<[string, Edit]>([
    ['anew', (d) => put(`${d}/guide/a.md`, 'built')],
    ['in place', (d) => writeFileSync(`${d}/guide/a.md`, 'built')],
  ])('keeps a committed page git replaced meanwhile, which the task wrote %s', (_, task) => {
    const s = laidOut(['guide/a.md', 'guide/b.md'])
    put(path.join(dist(), 'guide/a.md'), 'pulled')
    task(staged(s))
    put(path.join(staged(s), 'guide/b.md'), 'built')
    expect(s.restore()).toEqual([path.join(dist(), 'guide/a.md')])
    expect(tree(dist())).toEqual({ ...old, 'guide/a.md': 'pulled', 'guide/b.md': 'built' })
  })

  // The last link gone, its inode is the next file's.
  it.each<[string, Edit]>([
    ['made anew', (d) => (rmSync(`${d}/api.md`), writeFileSync(`${d}/api.md`, 'mine'))],
    [
      'made anew by a rename',
      (d) => {
        rmSync(`${d}/api.md`)
        writeFileSync(`${d}/api.md~`, 'mine')
        renameSync(`${d}/api.md~`, `${d}/api.md`)
      },
    ],
  ])('keeps a page the task had removed: %s', async (_, host) => {
    const s = laidOut()
    rmSync(staged(s), { recursive: true })
    await Bun.sleep(20)
    host(dist())
    s.restore()
    expect(tree(dist())).toEqual({ 'api.md': 'mine' })
  })

  // The task's own last write, not a person's: the file came back.
  it.each<[string, Edit, Record<string, string>]>([
    [
      'written, then deleted',
      (d) => (writeFileSync(`${d}/api.md`, 'x'), rmSync(`${d}/api.md`)),
      {},
    ],
    [
      'renamed, then written',
      (d) => (renameSync(`${d}/api.md`, `${d}/api.old`), appendFileSync(`${d}/api.old`, '+')),
      { 'api.old': 'old+' },
    ],
  ])('takes away a file the task %s', (_, task, made) => {
    const s = laidOut()
    task(staged(s))
    s.restore()
    const { 'api.md': _gone, ...rest } = old
    expect(tree(dist())).toEqual({ ...rest, ...made })
  })

  // A copied link has a date of its own: the host's, older, looked written since.
  it('takes away a link the task removed', async () => {
    symlinkSync('api.md', path.join(dist(), 'current'))
    await Bun.sleep(20)
    const s = laidOut()
    rmSync(path.join(staged(s), 'current'))
    s.restore()
    expect(tree(dist())).toEqual(old)
  })

  it('brings an empty folder the task put where a file was', () => {
    const s = laidOut()
    rmSync(path.join(staged(s), 'api.md'))
    mkdirSync(path.join(staged(s), 'api.md'))
    s.restore()
    expect(statSync(path.join(dist(), 'api.md')).isDirectory()).toBe(true)
  })

  it('writes nothing through a link put in the place of the folder', () => {
    const s = laidOut()
    writeFileSync(path.join(staged(s), 'api.md'), 'built')
    const other = path.join(dir, 'other')
    mkdirSync(other)
    rmSync(dist(), { recursive: true })
    symlinkSync(other, dist())
    expect(() => s.restore()).toThrow("could not put the task's output back in place")
    expect(readdirSync(other)).toEqual([])
  })

  it('says what the task left where a file took the place of the folder', () => {
    for (const leave of [
      (at: string) => writeFileSync(at, 'x'),
      (at: string) => symlinkSync('../src', at),
    ]) {
      const s = stage('')!
      rmSync(staged(s), { recursive: true })
      leave(staged(s))
      expect(() => s.restore()).toThrow(
        'the task left a file or a link at `dist`, which its write grant and outputs name as a folder',
      )
      expect(readdirSync(dist())).toEqual(['.mcp.json'])
    }
  })

  it('says so when the stage was removed under the task', () => {
    const s = stage('')!
    rmSync(path.join(dir, '.vx', 'tmp'), { recursive: true })
    expect(() => s.restore()).toThrow(
      /^the task's outputs were in \.vx\/tmp\/\S+, which was removed while it ran \(a `git clean`\?\): run it again$/,
    )
  })

  // A directory changes parent only with write on itself (its `..` moves):
  // a task's `chmod 555` output, or the host's from the last run, refused
  // the restore's rename and the stage's removal (EACCES) to its non-root
  // owner, and every later run failed sweeping that stage (2026-12-06).
  // Root writes regardless: CI's non-root runner proves these.
  const readOnly = (d: string) => {
    mkdirSync(path.join(d, 'sub'), { recursive: true })
    writeFileSync(path.join(d, 'sub', 'f'), 'new')
    chmodSync(path.join(d, 'sub'), 0o555)
    chmodSync(d, 0o555)
  }
  const reopen = (d: string) => {
    for (const p of [d, path.join(d, 'sub')]) if (existsSync(p)) chmodSync(p, 0o755)
  }

  it("puts a task's read-only directory in place", () => {
    const s = stage('')
    const staged = /--bind (\S+\/\.vx\/tmp\/[^\s/]+) /.exec(s!.wrapped)![1]!
    readOnly(path.join(staged, 'dist'))
    try {
      s!.restore()
      expect([readdirSync(path.join(dist(), 'sub')), statSync(dist()).mode & 0o777]).toEqual([
        ['f'],
        0o555,
      ])
      expect(readdirSync(path.join(dir, '.vx', 'tmp'))).toEqual([])
    } finally {
      reopen(dist())
      reopen(path.join(staged, 'dist'))
    }
  })

  it('sets a read-only host directory aside and sweeps a stage that holds one', async () => {
    readOnly(dist())
    const s = stage('')
    let left = ''
    try {
      s!.restore()
      expect(readdirSync(dist()).sort()).toEqual(['.mcp.json', 'sub'])
      const dead = Bun.spawn(['true'])
      await dead.exited
      left = path.join(dir, '.vx', 'tmp', `${dead.pid.toString(36)}-0123456789abcdef`)
      readOnly(path.join(left, 'dist'))
      sweepStaging(dir)
      expect(readdirSync(path.join(dir, '.vx', 'tmp'))).toEqual([])
    } finally {
      reopen(dist())
      if (left !== '') reopen(path.join(left, 'dist'))
    }
  })

  it.each([
    [' --ro-bind DIST/.mcp.json DIST/.mcp.json'],
    [' --ro-bind DIST DIST'],
    [' --tmpfs DIST/sub'],
  ])('stages none the line names elsewhere:%s', (extra) => {
    expect(stage(extra.replaceAll('DIST', dist()))).toBeUndefined()
  })
})

// A grant a run stages is the task's to remove; one it does not is refused.
describe.skipIf(!available || process.platform !== 'linux')(
  'removing a write grant in a run',
  () => {
    let root = ''
    beforeEach(async () => {
      root = realpathSync(await makeWorkspace({ prefix: 'vx-grant-rm-run-' }))
    })
    afterEach(() => rm(root, { recursive: true, force: true }))

    const quiet = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }
    const app = (command: string, write: string, outputs = '') =>
      addProject(root, 'app', {
        config: `export default { tasks: { t: { ${outputs} exec: {
        command: '${command}',
        sandbox: { allow: { read: ['.'], write: [${write}] } },
      } } } }\n`,
      }).then(async (dir) => {
        await mkdir(path.join(dir, 'dist'), { recursive: true })
        await writeFile(path.join(dir, 'dist', 'old.js'), 'old')
        return dir
      })

    // Staged, the output directory is no mount point: `rm -rf dist && tsc`
    // works (conformance sandbox/clean-and-rebuild-output-dir-passes), and
    // what the task writes beside it is reported and never reaches the host.
    const owned = "inputs: { files: [] }, outputs: { files: ['dist/**'] }, cache: true,"
    it('lets the task remove and rebuild it, and reports a write beside it', async () => {
      const dir = await app('rm -rf dist && mkdir dist && echo new > dist/new.js', "'dist/'", owned)
      const ok = await runVx({ cwd: root, tasks: ['t'], log: quiet })
      expect([ok.outcomes[0]?.status, ok.outcomes[0]?.sandbox?.lines ?? []]).toEqual([
        'success',
        [],
      ])
      expect(readdirSync(path.join(dir, 'dist'))).toEqual(['new.js'])
      expect(
        readdirSync(path.join(root, '.vx', 'tmp')).filter((n) => /-[0-9a-f]{16}$/.test(n)),
      ).toEqual([])

      await app(
        'rm -rf dist && mkdir dist && echo new > dist/new.js && echo x > stray.txt',
        "'dist/'",
        owned,
      )
      const r = await runVx({ cwd: root, tasks: ['t'], log: quiet })
      expect(r.outcomes[0]?.status).toBe('failed')
      expect(r.outcomes[0]?.sandbox?.lines?.some((l) => l.includes('stray.txt'))).toBe(true)
      expect(existsSync(path.join(dir, 'stray.txt'))).toBe(false)
    }, 30_000)

    // `'dist/'` and `'dist'` name one grant: it was linked into the stage
    // twice, the second threw, and nothing was staged.
    it('stages a grant named twice once', async () => {
      const dir = await app(
        'rm -rf dist && mkdir dist && echo new > dist/new.js',
        "'dist/', 'dist'",
        owned,
      )
      const r = await runVx({ cwd: root, tasks: ['t'], log: quiet })
      expect(r.outcomes[0]?.status).toBe('success')
      expect(readdirSync(path.join(dir, 'dist'))).toEqual(['new.js'])
    }, 30_000)

    // The root project's directory is the workspace's, masked whole and
    // remounted read-only: its stage went read-only with it, and `rm -rf
    // dist` failed in every root project (Docusaurus removes its build/).
    it('lets a root task remove and rebuild it, and reports a write beside it', async () => {
      const root_ = (command: string) =>
        writeFile(
          path.join(root, 'vx.config.mjs'),
          `export default { tasks: { t: { ${owned} exec: {
        command: '${command}', sandbox: { allow: { write: ['dist/'] } },
      } } } }\n`,
        )
      await mkdir(path.join(root, 'dist'), { recursive: true })
      await writeFile(path.join(root, 'dist', 'old.js'), 'old')
      await root_('rm -rf dist && mkdir dist && echo new > dist/new.js')
      const ok = await runVx({ cwd: root, tasks: ['t'], log: quiet })
      // The one line kept is the pass-time note that it read no folder of its own.
      const lines = (ok.outcomes[0]?.sandbox?.lines ?? []).filter(
        (l) => !l.includes('granted no read of its own working directory'),
      )
      expect([ok.outcomes[0]?.status, lines]).toEqual(['success', []])
      expect(readdirSync(path.join(root, 'dist'))).toEqual(['new.js'])
      expect(
        readdirSync(path.join(root, '.vx', 'tmp')).filter((n) => /-[0-9a-f]{16}$/.test(n)),
      ).toEqual([])

      await root_('rm -rf dist && mkdir dist && echo new > dist/new.js && echo x > stray.txt')
      const r = await runVx({ cwd: root, tasks: ['t'], log: quiet })
      expect(r.outcomes[0]?.status).toBe('failed')
      expect(r.outcomes[0]?.sandbox?.lines?.some((l) => l.includes('stray.txt'))).toBe(true)
      expect(existsSync(path.join(root, 'stray.txt'))).toBe(false)
    }, 30_000)

    // A script that goes on after a refused `rm` saved `dist/public/i`.
    it.each<[string, string, string[], object]>([
      ['packages/app', 'build/client', [], { files: ['build/client/**'] }],
      ['packages/app', '../../out/a', [], { files: [], workspaceFiles: ['out/a/**'] }],
      ['', 'dist', ['*.tsbuildinfo'], { files: ['dist/**'] }],
    ])(
      'clears and refills in %p: %s, granted beside %j',
      async (at, out, beside, outputs) => {
        const dir = path.join(root, at)
        if (at !== '') await addProject(root, 'app', {})
        mkdirSync(path.join(dir, 'public'), { recursive: true })
        const command = `rm -rf ${out}; cp -r public ${out}`
        const sandbox = { allow: { read: ['public/'], write: [`${out}/`, ...beside] } }
        const t = {
          cache: true,
          inputs: { files: ['public/**'] },
          outputs,
          exec: { command, sandbox },
        }
        const config = `export default ${JSON.stringify({ tasks: { t } })}\n`
        writeFileSync(path.join(dir, 'vx.config.mjs'), config)
        mkdirSync(path.join(dir, out, 'old'), { recursive: true })
        writeFileSync(path.join(dir, path.dirname(out), 'other'), 'kept\n')
        for (const n of [1, 2]) {
          writeFileSync(path.join(dir, 'public/i'), `${n}\n`)
          const r = await runVx({ cwd: root, tasks: ['t'], log: quiet })
          expect(r.outcomes[0]?.status).toBe('success')
          expect(readdirSync(path.join(dir, out))).toEqual(['i'])
        }
        expect(existsSync(path.join(dir, path.dirname(out), 'other'))).toBe(true)
      },
      30_000,
    )

    // The host's directory stays while the task runs: a concurrent task
    // still reads it, and a killed run loses nothing.
    it('keeps the host directory in place until the task ends', async () => {
      const dir = await app(
        'rm -rf dist && mkdir dist && echo new > dist/new.js && sleep 2',
        "'dist/'",
        owned,
      )
      const run = runVx({ cwd: root, tasks: ['t'], log: quiet })
      const tmp = path.join(root, '.vx', 'tmp')
      const staged = () => existsSync(tmp) && readdirSync(tmp).some((n) => /-[0-9a-f]{16}$/.test(n))
      for (let i = 0; i < 200 && !staged(); i++) await Bun.sleep(25)
      // vx cleared the stale output before the run; the task's own is not there yet.
      expect([staged(), readdirSync(path.join(dir, 'dist'))]).toEqual([true, []])
      expect((await run).outcomes[0]?.status).toBe('success')
      expect(readdirSync(path.join(dir, 'dist'))).toEqual(['new.js'])
    }, 30_000)

    it('never puts a link the task made in its place on the host', async () => {
      const dir = await app('rm -rf dist && ln -s /etc dist', "'dist/'", owned)
      // A temp root of its own: the shared one takes every other test
      // process's trace logs, and one written beside this run read as its
      // leak under load (2026-11-23).
      const own = mkdtempSync(path.join(os.tmpdir(), 'vx-grant-rm-'))
      const previous = process.env['CLAUDE_CODE_TMPDIR']
      process.env['CLAUDE_CODE_TMPDIR'] = own
      try {
        const logs = () =>
          existsSync(taskTmpRoot())
            ? readdirSync(taskTmpRoot()).filter((n) => n.startsWith('vx-strace-'))
            : []
        const r = await runVx({ cwd: root, tasks: ['t'], log: quiet })
        expect([r.outcomes[0]?.status, lstatSync(path.join(dir, 'dist')).isDirectory()]).toEqual([
          'failed',
          true,
        ])
        // The failed restore let the attempt's trace log go too (2026-11-23),
        // from the root the run used.
        expect([existsSync(taskTmpRoot()), logs()]).toEqual([true, []])
      } finally {
        if (previous === undefined) delete process.env['CLAUDE_CODE_TMPDIR']
        else process.env['CLAUDE_CODE_TMPDIR'] = previous
        rmSync(own, { recursive: true, force: true })
      }
    }, 30_000)

    // The refusal was the tool's `Read-only file system` alone, no word
    // from vx (2026-12-10): it names the grant and what works instead.
    const said = (claim: boolean): string =>
      'vx: the task removed or replaced `dist`, which the sandbox mounts in place for a write ' +
      'grant; a mount cannot be removed, so the call failed. Instead, remove what is inside ' +
      '(`rm -rf dist/*`)' +
      (claim ? ' or claim `dist/**` in outputs, which lets the task remove it.' : '.')

    // A file grant in the task's directory binds the directory itself, so the
    // folder needs no mount of its own: `cp -r public dist` landed in it.
    it('lets the task replace it where the task directory is bound', async () => {
      const dir = await app(
        'rm -rf dist && mkdir dist && echo new > dist/new.js',
        "'dist/', 'out.txt'",
        owned,
      )
      const r = await runVx({ cwd: root, tasks: ['t'], log: quiet })
      expect([r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines ?? []]).toEqual(['success', []])
      expect(readdirSync(path.join(dir, 'dist'))).toEqual(['new.js'])
    }, 30_000)

    // The next run's grant of `dist/` would open where the link leads.
    it('keeps no link the task made in its place there', async () => {
      const dir = await app('rm -rf dist && ln -s /etc dist', "'dist/', 'out.txt'", owned)
      const r = await runVx({ cwd: root, tasks: ['t'], log: quiet })
      expect(r.outcomes[0]?.status).toBe('failed')
      expect(existsSync(path.join(dir, 'dist'))).toBe(false)
    }, 30_000)

    // Unlinked as `gen/client`, the file went from where the task could not write.
    it('takes nothing away behind a link the task made above it', async () => {
      const other = path.join(root, 'other')
      await mkdir(other)
      symlinkSync('/etc', path.join(other, 'client'))
      const dir = await app(
        `rm -rf gen && ln -s ${other} gen`,
        "'gen/client/', 'out.txt'",
        "outputs: { files: ['gen/client/**'] },",
      )
      const r = await runVx({ cwd: root, tasks: ['t'], log: quiet })
      expect(r.outcomes[0]?.status).toBe('failed')
      expect(lstatSync(path.join(other, 'client')).isSymbolicLink()).toBe(true)
      expect(lstatSync(path.join(dir, 'gen'), { throwIfNoEntry: false })).toBeUndefined()
    }, 30_000)

    // The other output's own refusal came first, and the next run's grant led to /etc.
    it('keeps none beside an output that could not be put back', async () => {
      const dir = await app(
        'rm -rf dist && ln -s /etc dist; echo > ../../out/p',
        "'dist/', 'out.txt', '../../out/p/'",
        "outputs: { files: ['dist/**'], workspaceFiles: ['out/p'] },",
      )
      const r = await runVx({ cwd: root, tasks: ['t'], log: quiet })
      expect(r.outcomes[0]?.status).toBe('failed')
      expect(lstatSync(path.join(dir, 'dist'), { throwIfNoEntry: false })).toBeUndefined()
    }, 30_000)

    // A grant no output claims whole may be another task's to read while
    // this one runs: it stays in place, and the removal is refused.
    it('refuses the removal of a grant no output claims', async () => {
      await app('rm -rf dist && echo new > dist/new.js', "'dist/'")
      const r = await runVx({ cwd: root, tasks: ['t'], log: quiet })
      expect([r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines]).toEqual([
        'failed',
        [said(true)],
      ])
    }, 30_000)

    // A write glob's folder is a mount too, and claiming it stages nothing.
    it('names a write glob’s folder the task removed', async () => {
      await app('rm -rf dist && mkdir -p dist && echo new > dist/new.js', "'dist/*.js'")
      const r = await runVx({ cwd: root, tasks: ['t'], log: quiet })
      expect([r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines?.at(-1)]).toEqual([
        'failed',
        said(false),
      ])
    }, 30_000)

    // A move onto it is refused the same way: the observer records a
    // move's source and destination.
    it('names a grant the task moved a folder onto', async () => {
      const dir = await app('true', "'dist/'")
      const lines = removedMounts(
        [`deny renameat ${dir}/tmp`, `deny renameat ${dir}/dist`],
        [`${dir}/dist`],
        [],
        dir,
        () => [`${dir}/dist`],
      ).map((v) => v.line)
      expect(lines).toEqual([said(true)])
    })

    // The delete may lie in a tool, where no command can change: a grant of
    // the folder above lets it through.
    it('names the folder above a nested grant', async () => {
      const dir = await app('true', "'a/dist/'")
      const [line] = removedMounts(
        [`deny rmdir ${dir}/a/dist`],
        [`${dir}/a/dist`],
        [],
        dir,
        () => [],
      )
      expect(line?.line).toEndWith(", or grant the folder above: `allow: { write: ['a/'] }`.")
    })

    // A command that survives the refusal ends as it would outside: nothing to say.
    it('CONTROL: a removal the command survives is not named', async () => {
      await app('rm -rf dist 2>/dev/null; echo new > dist/new.js', "'dist/'")
      const r = await runVx({ cwd: root, tasks: ['t'], log: quiet })
      expect([r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines ?? []]).toEqual(['success', []])
    }, 30_000)

    it('CONTROL: emptying the grant is no removal', async () => {
      await app('rm -rf dist/* && echo new > dist/new.js', "'dist/'")
      const r = await runVx({ cwd: root, tasks: ['t'], log: quiet })
      expect([r.outcomes[0]?.status, r.outcomes[0]?.sandbox?.lines ?? []]).toEqual(['success', []])
    }, 30_000)
  },
)
