// `docker()`: a container's clone checks out the tracked files as the run
// sees them. A `docker` on PATH runs the
// container's script here, with its mounts as directories.

import { afterAll, expect, it } from 'bun:test'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { WorkerSpawn } from '../src/index.js'
import { docker } from '../src/index.js'
import { snapshot } from '../src/tree.ts'

const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-docker-'))
// docker() mounts ~/.cache/vx/stores: a home of its own, as a sandboxed suite
// may not write the real one (a DTE worker keeps none, 2026-10-22).
const realHome = process.env['HOME']
const realXdg = process.env['XDG_CACHE_HOME']
process.env['HOME'] = path.join(dir, 'home')
delete process.env['XDG_CACHE_HOME']
afterAll(async () => {
  process.env['HOME'] = realHome
  if (realXdg !== undefined) process.env['XDG_CACHE_HOME'] = realXdg
  await rm(dir, { recursive: true, force: true })
})

/** The host's `vx` cache folder, as core places it; a container (Linux) keeps it in `~/.cache`. */
const hostVx = (home: string): string =>
  `${home}/${process.platform === 'darwin' ? 'Library/Caches' : '.cache'}/vx`

const git = (cwd: string, ...args: string[]): void => {
  const r = Bun.spawnSync(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', ...args], {
    cwd,
    stderr: 'pipe',
  })
  if (r.exitCode !== 0) throw new Error(r.stderr.toString())
}

it('a worker runs the tracked files as they are, uncommitted changes too', async () => {
  const root = path.join(dir, 'ws')
  const bin = path.join(dir, 'bin')
  Bun.spawnSync(['mkdir', '-p', root, bin])
  git(root, 'init', '-q')
  await writeFile(path.join(root, 'f'), 'committed\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'i')
  await writeFile(path.join(root, 'f'), 'uncommitted\n')

  const out = path.join(dir, 'out')
  await writeFile(
    path.join(bin, 'docker'),
    `#!/bin/sh
for a; do last=$a; done
src=$(printf '%s\\n' "$@" | sed -n 's#^\\(.*\\):/src:ro$#\\1#p')
printf '%s' "$last" | sed "s#/src#$src#g; s#\\(/tmp\\)\\{0,1\\}/work#${dir}/work#g; s#exec ./node_modules/.bin/vx dte worker#{ cat f; git rev-parse HEAD; git status --porcelain; } > ${out}#" | sh
`,
  )
  await chmod(path.join(bin, 'docker'), 0o755)
  const saved = process.env['PATH']
  process.env['PATH'] = `${bin}:${saved}`
  const head = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: root }).stdout.toString()
  try {
    const exited: string[] = []
    const adapter = docker({ image: 'x' })
    await adapter.spawn({
      id: 'small#1',
      size: 'small',
      max: 1,
      cpu: 1,
      memory: 1 << 30,
      index: 1,
      run: 'r1',
      relay: 'http://127.0.0.1:1',
      workspaceRoot: root,
      ...(await snapshot(root)),
      env: {},
      exited: (why) => exited.push(why),
    } as WorkerSpawn)
    let got = ''
    for (let i = 0; i < 100 && !got.endsWith(' f\n'); i++) {
      await Bun.sleep(50)
      got = await readFile(out, 'utf8').catch(() => '')
    }
    // The snapshot's commit is no one's: a build that baked in the commit id
    // named one that exists nowhere (2026-12-23).
    expect([got, exited.filter((w) => w !== 'exited 0')]).toEqual([
      `uncommitted\n${head}M  f\n`,
      [],
    ])
  } finally {
    process.env['PATH'] = saved
  }
}, 30_000)

// A linked worktree's `.git` names a folder of the main checkout, which the
// container did not have: every clone failed (2026-12-24).
it('a worker starts from a linked worktree, whose git folder lies elsewhere', async () => {
  const main = path.join(dir, 'main')
  const root = path.join(dir, 'linked')
  const bin = path.join(dir, 'bin-linked')
  Bun.spawnSync(['mkdir', '-p', main, bin])
  git(main, 'init', '-q')
  await writeFile(path.join(main, 'f'), 'main\n')
  git(main, 'add', '-A')
  git(main, 'commit', '-qm', 'i')
  git(main, 'worktree', 'add', '-q', '--detach', root)
  await writeFile(path.join(root, 'f'), 'linked\n')
  git(root, 'commit', '-qam', 'l')
  await writeFile(path.join(root, 'f'), 'edited\n')
  const out = path.join(dir, 'out-linked')
  // The container's `/src` is a checkout git can't read there: not to be touched.
  await writeFile(
    path.join(bin, 'docker'),
    `#!/bin/sh
for a; do last=$a; done
src=$(printf '%s\\n' "$@" | sed -n 's#^\\(.*\\):/src.git:ro$#\\1#p')
printf '%s' "$last" | sed "s#/src.git#$src#g; s#/src#/nowhere#g; s#\\(/tmp\\)\\{0,1\\}/work#${dir}/work-linked#g; s#exec ./node_modules/.bin/vx dte worker#{ cat f; git rev-parse HEAD; } > ${out}#" | sh
`,
  )
  await chmod(path.join(bin, 'docker'), 0o755)
  const saved = process.env['PATH']
  process.env['PATH'] = `${bin}:${saved}`
  const head = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: root }).stdout.toString()
  try {
    const ended = Promise.withResolvers<string>()
    await docker({ image: 'x' }).spawn({
      id: 'small#1',
      size: 'small',
      max: 1,
      cpu: 1,
      memory: 1 << 30,
      index: 1,
      run: 'r1',
      relay: 'http://127.0.0.1:1',
      workspaceRoot: root,
      ...(await snapshot(root)),
      env: {},
      exited: ended.resolve,
    } as WorkerSpawn)
    expect(await ended.promise).toBe('exited 0')
    expect(await readFile(out, 'utf8')).toBe(`edited\n${head}`)
  } finally {
    process.env['PATH'] = saved
  }
}, 30_000)

// `vx watch` runs again in one process: the next run's containers checked
// out the first run's tree (2026-10-24).
it('a worker of the next run checks out the tree as it is then', async () => {
  const root = path.join(dir, 'ws-again')
  const bin = path.join(dir, 'bin-again')
  Bun.spawnSync(['mkdir', '-p', root, bin])
  git(root, 'init', '-q')
  await writeFile(path.join(root, 'f'), 'first\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'i')
  const out = path.join(dir, 'out-again')
  await writeFile(
    path.join(bin, 'docker'),
    `#!/bin/sh
for a; do last=$a; done
src=$(printf '%s\\n' "$@" | sed -n 's#^\\(.*\\):/src:ro$#\\1#p')
printf '%s' "$last" | sed "s#/src#$src#g; s#\\(/tmp\\)\\{0,1\\}/work#${dir}/work-again#g; s#exec ./node_modules/.bin/vx dte worker#cat f > ${out}#" | sh
`,
  )
  await chmod(path.join(bin, 'docker'), 0o755)
  const saved = process.env['PATH']
  process.env['PATH'] = `${bin}:${saved}`
  const adapter = docker({ image: 'x' })
  const ran = async (run: string): Promise<string> => {
    await rm(out, { force: true })
    await rm(path.join(dir, 'work-again'), { recursive: true, force: true })
    await adapter.relay!()
    await adapter.spawn({
      id: 'small#1',
      size: 'small',
      max: 1,
      cpu: 1,
      memory: 1 << 30,
      index: 1,
      run,
      relay: 'http://127.0.0.1:1',
      workspaceRoot: root,
      commit: (await snapshot(root)).commit,
      env: {},
      exited: () => {},
    } as WorkerSpawn)
    let got = ''
    for (let i = 0; i < 100 && got === ''; i++) {
      await Bun.sleep(50)
      got = await readFile(out, 'utf8').catch(() => '')
    }
    await adapter.close!()
    return got
  }
  try {
    expect(await ran('r1')).toBe('first\n')
    await writeFile(path.join(root, 'f'), 'second\n')
    expect(await ran('r2')).toBe('second\n')
  } finally {
    process.env['PATH'] = saved
  }
}, 30_000)

it('says why a worker’s container ended before it joined', async () => {
  const root = path.join(dir, 'ws2')
  const bin = path.join(dir, 'bin2')
  Bun.spawnSync(['mkdir', '-p', root, bin])
  git(root, 'init', '-q')
  git(root, 'commit', '-q', '--allow-empty', '-m', 'i')
  await writeFile(
    path.join(bin, 'docker'),
    `#!/bin/sh\necho 'error: no bun in image' >&2\nexit 3\n`,
  )
  await chmod(path.join(bin, 'docker'), 0o755)
  const saved = process.env['PATH']
  process.env['PATH'] = `${bin}:${saved}`
  try {
    const exited = Promise.withResolvers<string>()
    await docker({ image: 'x' }).spawn({
      id: 'small#1',
      size: 'small',
      max: 1,
      cpu: 1,
      memory: 1 << 30,
      index: 2,
      run: 'r1',
      relay: 'http://127.0.0.1:1',
      workspaceRoot: root,
      commit: (await snapshot(root)).commit,
      env: {},
      exited: exited.resolve,
    } as WorkerSpawn)
    const why = await Promise.race([exited.promise, Bun.sleep(5_000).then(() => 'never said')])
    expect(why).toMatch(/^exited 3: error: no bun in image \(log: .+\)$/)
    const log = why.match(/\(log: ([^)]+)\)/)![1]!
    expect(await readFile(log, 'utf8')).toBe('error: no bun in image\n')
    // The log is the user's to read; the suite's to remove.
    await rm(path.dirname(log), { recursive: true, force: true })
  } finally {
    process.env['PATH'] = saved
  }
}, 30_000)

it('a worker shares this machine’s store: the same home, the same repository identity', async () => {
  const root = path.join(dir, 'ws3')
  const bin = path.join(dir, 'bin3')
  const home = path.join(dir, 'home')
  Bun.spawnSync(['mkdir', '-p', root, bin, home])
  git(root, 'init', '-q')
  git(root, 'remote', 'add', 'origin', 'https://example.test/ws.git')
  git(root, 'commit', '-q', '--allow-empty', '-m', 'i')
  const argv = path.join(dir, 'argv3')
  const out = path.join(dir, 'origin3')
  await writeFile(
    path.join(bin, 'docker'),
    `#!/bin/sh
printf '%s\\n' "$@" > ${argv}
for a; do last=$a; done
src=$(printf '%s\\n' "$@" | sed -n 's#^\\(.*\\):/src:ro$#\\1#p')
printf '%s' "$last" | sed "s#/src#$src#g; s#\\(/tmp\\)\\{0,1\\}/work#${dir}/work3#g; s#exec ./node_modules/.bin/vx dte worker#git remote get-url origin > ${out}#" | sh
`,
  )
  await chmod(path.join(bin, 'docker'), 0o755)
  const saved = { PATH: process.env['PATH'], HOME: process.env['HOME'] }
  process.env['PATH'] = `${bin}:${saved.PATH}`
  process.env['HOME'] = home
  // As root, so the store is at its own path on every platform.
  const uid = process.getuid!
  process.getuid = () => 0
  try {
    await docker({ image: 'x' }).spawn({
      id: 'small#1',
      size: 'small',
      max: 1,
      cpu: 1,
      memory: 1 << 30,
      index: 3,
      run: 'r1',
      relay: 'http://127.0.0.1:1',
      workspaceRoot: root,
      commit: (await snapshot(root)).commit,
      env: {},
      exited: () => {},
    } as WorkerSpawn)
    let got = ''
    for (let i = 0; i < 100 && got === ''; i++) {
      await Bun.sleep(50)
      got = await readFile(out, 'utf8').catch(() => '')
    }
    const args = (await readFile(argv, 'utf8')).split('\n')
    expect({
      origin: got,
      store: args.includes(`${hostVx(home)}:${home}/.cache/vx`),
      home: args.includes('HOME'),
    }).toEqual({ origin: 'https://example.test/ws.git\n', store: true, home: true })
  } finally {
    Object.assign(process.env, saved)
    process.getuid = uid
  }
}, 30_000)

it('on Linux, a container runs as this user, so what it writes in the store is this user’s', async () => {
  const root = path.join(dir, 'ws4')
  const bin = path.join(dir, 'bin4')
  const home = path.join(dir, 'home4')
  Bun.spawnSync(['mkdir', '-p', root, bin, home])
  git(root, 'init', '-q')
  git(root, 'commit', '-q', '--allow-empty', '-m', 'i')
  const argv = path.join(dir, 'argv4')
  // Written whole, then moved in: the file was there, still empty, when
  // the wait below saw it (2026-11-06, #5003's CI).
  await writeFile(
    path.join(bin, 'docker'),
    `#!/bin/sh\nprintf '%s\\n' "$@" > ${argv}.part\nmv ${argv}.part ${argv}\n`,
  )
  await chmod(path.join(bin, 'docker'), 0o755)
  const saved = { PATH: process.env['PATH'], HOME: process.env['HOME'] }
  const ids = { uid: process.getuid!, gid: process.getgid! }
  process.env['PATH'] = `${bin}:${saved.PATH}`
  process.env['HOME'] = home
  process.getuid = () => 1234
  process.getgid = () => 567
  try {
    await docker({ image: 'x' }).spawn({
      id: 'small#1',
      size: 'small',
      max: 1,
      cpu: 1,
      memory: 1 << 30,
      index: 4,
      run: 'r1',
      relay: 'http://127.0.0.1:1',
      workspaceRoot: root,
      commit: (await snapshot(root)).commit,
      env: {},
      exited: () => {},
    } as WorkerSpawn)
    for (let i = 0; i < 100 && !(await Bun.file(argv).exists()); i++) await Bun.sleep(20)
    const args = (await readFile(argv, 'utf8')).split('\n')
    const linux = process.platform === 'linux'
    expect({
      user: args.includes('1234:567'),
      store: args.includes(`${hostVx(home)}:${linux ? '/tmp' : home}/.cache/vx`),
      clone: args.some((a) =>
        a.includes(linux ? 'git clone -q /src /tmp/work' : 'git clone -q /src /work'),
      ),
    }).toEqual({ user: linux, store: true, clone: true })
  } finally {
    Object.assign(process.env, saved)
    process.getuid = ids.uid
    process.getgid = ids.gid
  }
}, 30_000)
