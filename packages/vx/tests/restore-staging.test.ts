// A restore stages every entry in the workspace's `.vx/tmp/<pid>-<n>/`,
// never in an output folder, and renames each over its target; the next
// run sweeps the staging a killed run left, never a live run's (M,
// 2026-10-16). A target on another filesystem goes through a temp beside
// it, and a setgid directory's group is kept.

import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import * as fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, spyOn } from 'bun:test'
import { extractArtifactStream } from '../src/cache/archive.js'
import { Cache, holdStage, stagePutBack, sweepStaging } from '../src/cache/index.js'
import { tarPack } from '../src/cache/tar-stream.js'
import * as writeFile from '../src/util/write-file.js'
import { withSum } from './helpers/artifact-sum.js'
import { vx } from './helpers/parity.js'
import { streamOf } from './helpers/stream.js'
import { TAR_STORE } from './helpers/tar-store.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

function dir(prefix: string, under = os.tmpdir()): string {
  const d = mkdtempSync(path.join(under, prefix))
  made.push(d)
  return d
}

async function artifact(files: Record<string, string>): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  const entries = Object.entries(files).map(([name, body]) => ({
    name: `outputs/${name}`,
    size: Buffer.byteLength(body),
    body,
  }))
  for await (const c of tarPack(entries)) parts.push(c)
  return withSum(new Uint8Array(await new Blob(parts).arrayBuffer()))
}

/** Every file under `root`, relative. */
function filesUnder(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) =>
      path
        .join(e.parentPath, e.name)
        .slice(root.length + 1)
        .split(path.sep)
        .join('/'),
    )
    .sort()
}

it('a restore writes nothing into an output folder before it renames', async () => {
  const ws = dir('vx-staging-')
  const dest = path.join(ws, 'app')
  mkdirSync(path.join(dest, 'dist'), { recursive: true })
  writeFileSync(path.join(dest, 'dist', 'a.js'), 'old\n')
  let during: string[] = []
  await extractArtifactStream(
    streamOf(await artifact({ 'dist/a.js': 'new\n', 'dist/sub/b.js': 'b\n' })),
    dest,
    undefined,
    () => {
      during = filesUnder(dest)
    },
    undefined,
    ws,
  )
  // Small entries may still be in flight to `.vx/tmp/` here; none is in dest.
  expect(during).toEqual(['dist/a.js'])
  expect(readFileSync(path.join(dest, 'dist', 'a.js'), 'utf8')).toBe('new\n')
  // The renames empty the staging; its ignore file stays.
  expect(filesUnder(path.join(ws, '.vx', 'tmp'))).toEqual(['.gitignore'])
})

it('a staging directory removed between two restores is made again', async () => {
  const ws = dir('vx-staging-gone-')
  const dest = path.join(ws, 'app')
  const restore = async (body: string) =>
    extractArtifactStream(
      streamOf(await artifact({ 'dist/a.js': body })),
      dest,
      undefined,
      undefined,
      undefined,
      ws,
    )
  await restore('one\n')
  rmSync(path.join(ws, '.vx', 'tmp'), { recursive: true })
  await restore('two\n')
  expect(readFileSync(path.join(dest, 'dist', 'a.js'), 'utf8')).toBe('two\n')
})

it('a failed restore leaves no staging and the outputs as they were', async () => {
  const ws = dir('vx-staging-fail-')
  const dest = path.join(ws, 'app')
  mkdirSync(path.join(dest, 'dist'), { recursive: true })
  writeFileSync(path.join(dest, 'dist', 'a.js'), 'old\n')
  const err = await extractArtifactStream(
    streamOf(await artifact({ 'dist/a.js': 'new\n' })),
    dest,
    undefined,
    () => {
      throw new Error('verify refused')
    },
    undefined,
    ws,
  ).then(
    () => null,
    (e: unknown) => e,
  )
  expect(err).toBeInstanceOf(Error)
  expect(readFileSync(path.join(dest, 'dist', 'a.js'), 'utf8')).toBe('old\n')
  expect(filesUnder(path.join(ws, '.vx', 'tmp'))).toEqual(['.gitignore'])
})

// A missing output folder is built whole in the staging and renamed in
// once: a rename per file, each across directories out of one staging
// directory, doubled the kernel time of a 5,000-artifact restore
// (2026-10-17), and a reader saw the folder half filled.
it('a missing output folder appears whole, never part filled', async () => {
  const ws = dir('vx-staging-tree-')
  const dest = path.join(ws, 'app')
  mkdirSync(dest)
  const files: Record<string, string> = {}
  for (let i = 0; i < 200; i++) files[`dist/f${i}.js`] = `${i}\n`
  const bytes = await artifact(files)
  const seen = new Set<number>()
  let polling = true
  const poll = (): void => {
    const d = path.join(dest, 'dist')
    seen.add(existsSync(d) ? readdirSync(d).length : -1)
    if (polling) setImmediate(poll)
  }
  poll()
  await extractArtifactStream(streamOf(bytes), dest, undefined, undefined, undefined, ws)
  polling = false
  poll()
  expect([...seen].filter((n) => n !== -1 && n !== 200)).toEqual([])
  expect(filesUnder(path.join(dest, 'dist')).length).toBe(200)
  expect(filesUnder(path.join(ws, '.vx', 'tmp'))).toEqual(['.gitignore'])
})

it('an output folder made while the restore staged takes its entries one by one', async () => {
  const ws = dir('vx-staging-tree-race-')
  const dest = path.join(ws, 'app')
  mkdirSync(dest)
  await extractArtifactStream(
    streamOf(await artifact({ 'dist/a.js': 'a\n', 'dist/sub/b.js': 'b\n' })),
    dest,
    undefined,
    () => {
      mkdirSync(path.join(dest, 'dist', 'sub'), { recursive: true })
      writeFileSync(path.join(dest, 'dist', 'other.js'), 'other\n')
    },
    undefined,
    ws,
  )
  expect(filesUnder(path.join(dest, 'dist'))).toEqual(['a.js', 'other.js', 'sub/b.js'])
  expect(filesUnder(path.join(ws, '.vx', 'tmp'))).toEqual(['.gitignore'])
})

it('a failed restore into a missing folder leaves neither the folder nor its staging', async () => {
  const ws = dir('vx-staging-tree-fail-')
  const dest = path.join(ws, 'app')
  mkdirSync(dest)
  const err = await extractArtifactStream(
    streamOf(await artifact({ 'dist/a.js': 'a\n', 'dist/sub/b.js': 'b\n' })),
    dest,
    undefined,
    () => {
      throw new Error('verify refused')
    },
    undefined,
    ws,
  ).then(
    () => null,
    (e: unknown) => e,
  )
  expect(err).toBeInstanceOf(Error)
  expect(existsSync(path.join(dest, 'dist'))).toBe(false)
  const left = readdirSync(path.join(ws, '.vx', 'tmp'), { recursive: true }).sort((a, b) =>
    a < b ? -1 : 1,
  )
  expect(left).toHaveLength(2)
  expect(left[0]).toBe('.gitignore')
  expect(left[1]).toStartWith(`${process.pid.toString(36)}-`)
})

// A tmpfs beside the disk: the only second filesystem a test reaches
// without a mount.
const otherFs =
  process.platform === 'linux' &&
  existsSync('/dev/shm') &&
  statSync('/dev/shm').dev !== statSync(os.tmpdir()).dev

it.skipIf(!otherFs)(
  'a target on another filesystem than the staging lands through a temp beside it',
  async () => {
    const ws = dir('vx-staging-xdev-', '/dev/shm')
    const dest = dir('vx-staging-xdev-dest-')
    mkdirSync(path.join(dest, 'dist'))
    writeFileSync(path.join(dest, 'dist', 'a.js'), 'old\n')
    await extractArtifactStream(
      streamOf(await artifact({ 'dist/a.js': 'new\n' })),
      dest,
      undefined,
      undefined,
      undefined,
      ws,
    )
    expect(readFileSync(path.join(dest, 'dist', 'a.js'), 'utf8')).toBe('new\n')
    expect(filesUnder(dest)).toEqual(['dist/a.js'])
    expect(filesUnder(path.join(ws, '.vx', 'tmp'))).toEqual(['.gitignore'])
  },
)

// A group this process may give a file other than its own: a supplementary
// one, or for root any gid. A user namespace maps only some (the sandbox's:
// chown gives EINVAL for the rest), so each candidate is tried.
function chownable(): number | undefined {
  const egid = process.getegid!()
  const candidates = process.getgroups!().filter((g) => g !== egid)
  if (process.getuid!() === 0) candidates.push(4242)
  const probe = path.join(mkdtempSync(path.join(os.tmpdir(), 'vx-chown-')), 'f')
  writeFileSync(probe, '')
  try {
    return candidates.find((g) => {
      try {
        chownSync(probe, process.getuid!(), g)
        return true
      } catch {
        return false
      }
    })
  } finally {
    rmSync(path.dirname(probe), { recursive: true })
  }
}
const otherGroup = chownable()

it.skipIf(otherGroup === undefined)(
  'a file restored into a setgid directory takes its group',
  async () => {
    const group = otherGroup
    const ws = dir('vx-staging-sgid-')
    const dest = path.join(ws, 'app')
    const out = path.join(dest, 'dist')
    mkdirSync(out, { recursive: true })
    chownSync(out, process.getuid!(), group!)
    chmodSync(out, 0o2775)
    await extractArtifactStream(
      streamOf(await artifact({ 'dist/a.js': 'new\n' })),
      dest,
      undefined,
      undefined,
      undefined,
      ws,
    )
    expect(statSync(path.join(out, 'a.js')).gid).toBe(group!)
  },
)

it("the next run sweeps a killed run's staging and leaves a live run's", async () => {
  const root = await makeWorkspace({ prefix: 'vx-staging-sweep-' })
  made.push(root)
  await addProject(root, 'app', {
    config: `export default { tasks: { build: {
        exec: { command: 'mkdir -p dist && echo a > dist/a.txt' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
      } } }`,
    files: { 'src/in.txt': 'v1\n' },
  })
  const git = gitIn(root)
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
  const tmp = path.join(root, '.vx', 'tmp')
  // A pid above any pid_max: its run is gone. This test's own pid is live.
  const dead = path.join(tmp, 'zzzzzz-1')
  const live = path.join(tmp, `${process.pid.toString(36)}-1`)
  for (const d of [dead, live]) {
    mkdirSync(d, { recursive: true })
    writeFileSync(path.join(d, '0'), 'partial')
  }
  const r = await vx(root, ['run', 'build', '--all', '--cache-dir', path.join(root, '.cache')])
  expect(`${r.code}\n${r.err}`).toStartWith('0\n')
  expect([existsSync(dead), existsSync(live)]).toEqual([false, true])
}, 60_000)

// In a container vx is pid 1 on every run: a killed run's staging carried
// this run's names, no sweep took it (its pid reads as live), and the next
// restore met its leftovers ("EEXIST … mkdir '.vx/tmp/1-0/0'") every run.
it("a killed run's staging under this process's pid blocks no restore", async () => {
  const ws = dir('vx-staging-pid-')
  const left = path.join(ws, '.vx', 'tmp', `${process.pid.toString(36)}-0`)
  for (let i = 0; i < 64; i++) mkdirSync(path.join(left, i.toString(36), 'x'), { recursive: true })
  const dest = path.join(ws, 'app')
  await extractArtifactStream(
    streamOf(await artifact({ 'dist/a.js': 'a\n', 'dist/b.js': 'b\n' })),
    dest,
    undefined,
    undefined,
    undefined,
    ws,
  )
  expect(filesUnder(path.join(dest, 'dist'))).toEqual(['a.js', 'b.js'])
  sweepStaging(ws)
  expect(existsSync(left)).toBe(false)
})

// ... and none of them was ever swept: a host folder a killed sandbox's
// restore had set aside never went back. Only what this process holds stays.
it("a sweep takes another run's staging under this pid, keeps this process's", () => {
  const ws = dir('vx-staging-pid-sweep-')
  const tmp = path.join(ws, '.vx', 'tmp')
  const dead = path.join(tmp, `${process.pid.toString(36)}-dead`)
  const mine = path.join(tmp, `${process.pid.toString(36)}-mine`)
  const dist = path.join(ws, 'app', 'dist')
  mkdirSync(path.join(dead, '.host-dist'), { recursive: true })
  writeFileSync(path.join(dead, '.host-dist', 'a.js'), 'old\n')
  writeFileSync(stagePutBack(dead), dist)
  mkdirSync(path.dirname(dist))
  mkdirSync(mine, { recursive: true })
  writeFileSync(path.join(mine, '0'), 'partial')
  holdStage(mine)
  sweepStaging(ws)
  expect([existsSync(dead), existsSync(mine)]).toEqual([false, true])
  expect(readFileSync(path.join(dist, 'a.js'), 'utf8')).toBe('old\n')
})

it('a target already holding the bytes stays, with the entry mode', async () => {
  const ws = dir('vx-staging-same-')
  const dest = path.join(ws, 'app')
  const file = path.join(dest, 'dist', 'a.js')
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, 'same\n')
  chmodSync(file, 0o755)
  const before = statSync(file).ino
  await extractArtifactStream(
    streamOf(await artifact({ 'dist/a.js': 'same\n' })),
    dest,
    undefined,
    undefined,
    undefined,
    ws,
  )
  const after = statSync(file)
  expect([after.ino, after.mode & 0o777]).toEqual([before, 0o644])
})

// A read-only source mount with writable output volumes: the outputs could
// be written, `.vx/tmp/` could not, and the restore told the user to make
// the outputs writable (2026-11-11). Root ignores permission bits, so the
// read-only mount is a refused `mkdirSync` under `.vx/`.
for (const [form, store] of [
  ['tree', undefined],
  ['archive', TAR_STORE],
] as const) {
  it(`a restore (${form} form) whose staging cannot be made names .vx/tmp, not the outputs`, async () => {
    const ws = dir('vx-staging-ro-')
    const proj = path.join(ws, 'app')
    const out = path.join(proj, 'dist', 'a.js')
    mkdirSync(path.dirname(out), { recursive: true })
    writeFileSync(out, 'a\n')
    const cacheDir = dir('vx-staging-ro-cache-')
    const cache = new Cache(cacheDir, undefined, undefined, undefined, undefined, undefined, store)
    const realMkdir = fs.mkdirSync
    const spy = spyOn(fs, 'mkdirSync').mockImplementation(((p: fs.PathLike, o?: unknown) => {
      if (String(p).startsWith(path.join(ws, '.vx'))) {
        throw Object.assign(new Error(`EROFS: read-only file system, mkdir '${String(p)}'`), {
          code: 'EROFS',
          path: String(p),
        })
      }
      return realMkdir(p, o as fs.MakeDirectoryOptions)
    }) as typeof fs.mkdirSync)
    try {
      await cache.save({
        hash: 'h-ro-stage',
        projectDir: proj,
        outputFiles: [out],
        entry: { taskId: 'app#build', command: 'c', durationMs: 1, stdout: '' },
      })
      rmSync(path.join(proj, 'dist'), { recursive: true })
      const err = await cache.restoreOutputs('h-ro-stage', proj, ws).then(
        () => null,
        (e: unknown) => e as Error,
      )
      expect(err?.message).toMatch(
        /^restore of h-ro-stage into .*app could not stage its outputs: restores stage in .*\/\.vx\/tmp, which is not writable \(EROFS: .*\)\. Make it writable by this user \(a writable mount or volume over a read-only checkout\)\.$/,
      )
    } finally {
      spy.mockRestore()
      cache.close()
    }
  })
}

// A project directory this user cannot write, with `.vx/tmp/` writable: the
// rename out of staging is refused at its destination, and the restore told
// the user to make `.vx/tmp` writable (2026-12-05). Root ignores permission
// bits, so the refusal is the rename's, as Bun reports it (path and dest).
for (const [form, store] of [
  ['tree', undefined],
  ['archive', TAR_STORE],
] as const) {
  it(`a restore (${form} form) refused at the output's directory names the outputs, not .vx/tmp`, async () => {
    const ws = dir('vx-staging-dest-')
    const proj = path.join(ws, 'app')
    const out = path.join(proj, 'dist', 'a.js')
    mkdirSync(path.dirname(out), { recursive: true })
    writeFileSync(out, 'a\n')
    const cacheDir = dir('vx-staging-dest-cache-')
    const cache = new Cache(cacheDir, undefined, undefined, undefined, undefined, undefined, store)
    const refuse = (from: fs.PathLike, to: fs.PathLike): never => {
      throw Object.assign(
        new Error(`EACCES: permission denied, rename '${String(from)}' -> '${String(to)}'`),
        { code: 'EACCES', path: String(from), dest: String(to) },
      )
    }
    const spies = [
      spyOn(writeFile, 'renameNew').mockImplementation(async (f, t) => refuse(f, t)),
      spyOn(fs.promises, 'rename').mockImplementation(async (f, t) => refuse(f, t)),
    ]
    try {
      await cache.save({
        hash: 'h-dest',
        projectDir: proj,
        outputFiles: [out],
        entry: { taskId: 'app#build', command: 'c', durationMs: 1, stdout: '' },
      })
      rmSync(path.join(proj, 'dist'), { recursive: true })
      const err = await cache.restoreOutputs('h-dest', proj, ws).then(
        () => null,
        (e: unknown) => e as Error,
      )
      expect(err?.message).toMatch(
        /^restore of h-dest into .*app could not write its outputs \(EACCES: .*\)\. Make the declared output paths writable by this user, or stop declaring them as outputs\.$/,
      )
    } finally {
      for (const s of spies) s.mockRestore()
      cache.close()
    }
  })
}
