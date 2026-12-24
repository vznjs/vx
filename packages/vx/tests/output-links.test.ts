// A symlink under a task's outputs is cached and restored as a link, as
// Turbo and Nx keep it (M's call, 2026-10-16): a link to a file came back
// as a copy of its target, and a link to a directory failed every save
// ("vx stores regular files only"), so a Next.js standalone or pnpm layout
// never hit. A link whose target leaves the workspace or lies in .git is
// refused on save and on restore; an absolute one into the workspace is
// kept relative.

import {
  existsSync,
  lstatSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { mkdtempSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { extractArtifactStream, planOfTree } from '../src/cache/archive.js'
import { tarPack } from '../src/cache/tar-stream.js'
import { withSum } from './helpers/artifact-sum.js'
import { vx } from './helpers/parity.js'
import { streamOf } from './helpers/stream.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

const TIMEOUT = 60_000
const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

async function workspace(
  command: string,
  outputs = "{ files: ['dist/**'] }",
): Promise<{ root: string; dir: string }> {
  const root = await makeWorkspace({ prefix: 'vx-links-' })
  made.push(root)
  writeFileSync(path.join(root, '.gitignore'), 'out/\n')
  const dir = await addProject(root, 'app', {
    config: `export default { tasks: { build: {
      exec: { command: ${JSON.stringify(command)}, timeout: '20s' },
      inputs: { files: ['src/**'] }, outputs: ${outputs}, cache: true,
    } } }`,
    files: { 'src/in.txt': 'v1\n', '.gitignore': 'dist/\n' },
  })
  const git = gitIn(root)
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
  return { root, dir }
}

const build = (root: string) =>
  vx(root, ['run', 'build', '--all', '--cache-dir', path.join(root, '.cache')])

async function ok(root: string): Promise<string> {
  const r = await build(root)
  expect(`${r.code}\n${r.err}`).toStartWith('0\n')
  return r.out + r.err
}

it.skipIf(process.platform === 'win32')(
  'a link to a file and a link to a directory come back as links',
  async () => {
    const { root, dir } = await workspace(
      'rm -rf dist && mkdir -p dist/sub && echo real > dist/real.txt && echo s > dist/sub/s.txt && ln -s real.txt dist/link.txt && ln -s sub dist/linkdir',
    )
    expect(await ok(root)).toContain('local 1↑')
    rmSync(path.join(dir, 'dist'), { recursive: true })
    expect(await ok(root)).toContain('1↓')
    expect(readlinkSync(path.join(dir, 'dist/link.txt'))).toBe('real.txt')
    expect(readlinkSync(path.join(dir, 'dist/linkdir'))).toBe('sub')
    expect(lstatSync(path.join(dir, 'dist/real.txt')).isFile()).toBe(true)
    // The tree a hit leaves is current: the next run restores nothing.
    expect(await ok(root)).toContain('local 1✓')
  },
  TIMEOUT,
)

it(
  'a link both kinds of outputs name comes back once',
  async () => {
    const { root, dir } = await workspace(
      'rm -rf dist && mkdir dist && echo a > dist/a.js && ln -s a.js dist/latest.js',
      "{ files: ['dist/**'], workspaceFiles: ['packages/app/dist/**'] }",
    )
    expect(await ok(root)).toContain('local 1↑')
    rmSync(path.join(dir, 'dist'), { recursive: true })
    expect(await ok(root)).toContain('1↓')
    expect(readlinkSync(path.join(dir, 'dist/latest.js'))).toBe('a.js')
  },
  TIMEOUT,
)

// Turbo #6838 (a link target past tar's 100-byte linkname) and #7628 (a
// directory past ustar's path fields).
it.skipIf(process.platform === 'win32')(
  'a link with a 300-byte target and an empty directory 300 bytes deep come back',
  async () => {
    const deep = ['a', 'b', 'c'].map((c) => c.repeat(100)).join('/')
    const { root, dir } = await workspace(
      `rm -rf dist && mkdir -p dist/${deep}/empty && echo t > dist/${deep}/t.txt && ln -s ${deep}/t.txt dist/link`,
    )
    expect(await ok(root)).toContain('local 1↑')
    rmSync(path.join(dir, 'dist'), { recursive: true })
    expect(await ok(root)).toContain('1↓')
    expect(readlinkSync(path.join(dir, 'dist/link'))).toBe(`${deep}/t.txt`)
    expect(statSync(path.join(dir, 'dist', deep, 'empty')).isDirectory()).toBe(true)
  },
  TIMEOUT,
)

// Turbo restores a link whose target is not there (vercel/turborepo#1071):
// a build may leave one for a later step to fill.
it.skipIf(process.platform === 'win32')(
  'a dangling link inside the project comes back as the same link',
  async () => {
    const { root, dir } = await workspace(
      'rm -rf dist && mkdir -p dist && echo a > dist/a.txt && ln -s later.txt dist/link.txt',
    )
    await ok(root)
    rmSync(path.join(dir, 'dist'), { recursive: true })
    expect(await ok(root)).toContain('1↓')
    expect(readlinkSync(path.join(dir, 'dist/link.txt'))).toBe('later.txt')
    expect(existsSync(path.join(dir, 'dist/later.txt'))).toBe(false)
  },
  TIMEOUT,
)

it.skipIf(process.platform === 'win32')(
  'an output named outright that is a link out of the project, or dangling, comes back as a link',
  async () => {
    // Bun.Glob finds no literal whose link leaves its cwd or dangles: the
    // save stored an empty artifact and the next run was up to date with no
    // file. Under a glob (`dist/**`) the same link was kept.
    const { root, dir } = await workspace(
      'mkdir -p o && ln -sfn ../.gitignore up.txt && ln -sfn later.txt dang.txt && ln -sfn ../../.gitignore o/up.txt',
      "{ files: ['up.txt', 'dang.txt', 'o/up.txt'] }",
    )
    writeFileSync(path.join(dir, '.gitignore'), 'up.txt\ndang.txt\no/\n')
    expect(await ok(root)).toContain('local 1↑')
    for (const f of ['up.txt', 'dang.txt', 'o']) rmSync(path.join(dir, f), { recursive: true })
    expect(await ok(root)).toContain('1↓')
    expect(readlinkSync(path.join(dir, 'up.txt'))).toBe('../.gitignore')
    expect(readlinkSync(path.join(dir, 'dang.txt'))).toBe('later.txt')
    expect(readlinkSync(path.join(dir, 'o/up.txt'))).toBe('../../.gitignore')
  },
  TIMEOUT,
)

it.skipIf(process.platform === 'win32')(
  'a link pointed elsewhere since the hit is put back, even at the same length',
  async () => {
    const { root, dir } = await workspace(
      'rm -rf dist && mkdir -p dist && echo a > dist/a.txt && echo b > dist/b.txt && ln -s a.txt dist/link.txt',
    )
    await ok(root)
    await ok(root)
    const link = path.join(dir, 'dist/link.txt')
    unlinkSync(link)
    symlinkSync('b.txt', link)
    await ok(root)
    expect(readlinkSync(link)).toBe('a.txt')
  },
  TIMEOUT,
)

it.skipIf(process.platform === 'win32')(
  'a link out of the workspace or into .git fails the save and names the link',
  async () => {
    const out = await workspace(
      'rm -rf dist && mkdir -p dist && ln -s ../../../../../etc/hosts dist/x',
    )
    const r = await build(out.root)
    expect(r.out + r.err).toMatch(
      /output dist\/x is a symlink to \.\.\/\.\.\/\.\.\/\.\.\/\.\.\/etc\/hosts, outside the workspace/,
    )
    // A venv's `bin/python -> /usr/local/bin/python3` was told it named
    // this machine's checkout: it names a path outside the workspace.
    const sys = await workspace('rm -rf dist && mkdir -p dist && ln -s /usr/bin/env dist/python')
    const venv = await build(sys.root)
    expect(venv.out + venv.err).toMatch(
      /output dist\/python is a symlink to \/usr\/bin\/env, an absolute path outside the workspace: vx restores a link as written, and a project's outputs stay in its workspace — emit a file there \(a copy\), or take it back with a '!' entry/,
    )
    // Every restore refuses a link into .git, so a save that kept one
    // stored an entry no machine could hit.
    const git = await workspace(
      'rm -rf dist && mkdir -p dist && echo a > dist/a.txt && ln -s ../../../.git/config dist/x',
    )
    const r3 = await build(git.root)
    expect(r3.out + r3.err).toContain(
      'output dist/x is a symlink to ../../../.git/config, inside .git',
    )
    expect(r3.out + r3.err).not.toContain('↑')
  },
  TIMEOUT,
)

// A FIFO the task wrote under its outputs stays out of the entry (it holds
// no bytes, nx#35228), but it was dropped without a word, so a hit restored
// the tree without it and nothing said why.
it.skipIf(process.platform === 'win32')(
  'a FIFO under the outputs is named when the save leaves it out',
  async () => {
    const { root } = await workspace(
      'rm -rf dist && mkdir -p dist && echo a > dist/a.txt && mkfifo dist/pipe',
    )
    const out = await ok(root)
    expect(out).toContain(
      '[vx] app#build: dist/pipe is not a regular file or symlink (a FIFO, socket or device): vx does not cache it',
    )
    expect(out).toContain('local 1↑')
  },
  TIMEOUT,
)

// The clean before a run or a restore skipped what is not a file or a link:
// a FIFO left at a declared output path hung the task that wrote there,
// and a stray one survived a hit, so the tree was not the entry's.
it.skipIf(process.platform === 'win32')(
  'a FIFO left at a declared output path is cleaned before the task runs',
  async () => {
    const { root, dir } = await workspace('mkdir -p dist && cat src/in.txt > dist/out')
    mkdirSync(path.join(dir, 'dist'))
    expect(Bun.spawnSync(['mkfifo', path.join(dir, 'dist/out')]).exitCode).toBe(0)
    const out = await ok(root)
    expect(out).not.toContain('not a regular file')
    expect(lstatSync(path.join(dir, 'dist/out')).isFile()).toBe(true)
    expect(await Bun.file(path.join(dir, 'dist/out')).text()).toBe('v1\n')
  },
  TIMEOUT,
)

it.skipIf(process.platform === 'win32')(
  'a FIFO left at a workspaceFiles output path is cleaned before the task runs',
  async () => {
    const { root } = await workspace(
      'mkdir -p ../../out && cat src/in.txt > ../../out/x',
      "{ files: [], workspaceFiles: ['out/**'] }",
    )
    mkdirSync(path.join(root, 'out'))
    expect(Bun.spawnSync(['mkfifo', path.join(root, 'out/x')]).exitCode).toBe(0)
    const out = await ok(root)
    expect(out).not.toContain('not a regular file')
    expect(await Bun.file(path.join(root, 'out/x')).text()).toBe('v1\n')
  },
  TIMEOUT,
)

it.skipIf(process.platform === 'win32')(
  'a stray FIFO under the outputs is gone after a hit restores',
  async () => {
    const { root, dir } = await workspace('mkdir -p dist && echo a > dist/a.txt')
    expect(await ok(root)).toContain('local 1↑')
    writeFileSync(path.join(dir, 'dist/a.txt'), 'z\n')
    expect(Bun.spawnSync(['mkfifo', path.join(dir, 'dist/stray')]).exitCode).toBe(0)
    expect(await ok(root)).toContain('1↓')
    expect(await Bun.file(path.join(dir, 'dist/a.txt')).text()).toBe('a\n')
    expect(lstatSync(path.join(dir, 'dist/stray'), { throwIfNoEntry: false })).toBeUndefined()
  },
  TIMEOUT,
)

// Both link checks read the target as text against the root's absolute
// path: `../../../../<root's name>/packages/app/src/in.txt` leaves the workspace and
// comes back, so it saved here and every checkout under another name
// refused it as a corrupt artifact. A link that passes above the root at
// any step is out, on save and on restore alike.
it.skipIf(process.platform === 'win32')(
  'a link that leaves the workspace and comes back fails the save',
  async () => {
    const { root } = await workspace(
      'mkdir -p dist && echo a > dist/a.txt && ln -s "../../../../$(basename "$(dirname "$(dirname "$PWD")")")/packages/app/src/in.txt" dist/l',
    )
    const r = await build(root)
    expect(r.out + r.err).toContain(
      `output dist/l is a symlink to ../../../../${path.basename(root)}/packages/app/src/in.txt, outside the workspace`,
    )
    expect(r.out + r.err).not.toContain('↑')
  },
  TIMEOUT,
)

it.skipIf(process.platform === 'win32')(
  'an artifact whose link leaves the workspace and comes back restores nothing',
  async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), 'vx-links-back-'))
    made.push(ws)
    const dest = path.join(ws, 'app')
    mkdirSync(dest)
    const err = await extractArtifactStream(
      streamOf(
        await artifact({ links: { 'outputs/dist/l': `../../../${path.basename(ws)}/app/x` } }),
      ),
      dest,
      ws,
      undefined,
      undefined,
      ws,
    ).then(
      () => null,
      (e: unknown) => e,
    )
    expect(String(err)).toContain(
      'ArchiveSecurityError: archive link outputs/dist/l points out of the workspace',
    )
    expect(lstatSync(path.join(dest, 'dist/l'), { throwIfNoEntry: false })).toBeUndefined()
  },
)

// Saved before the save refused it, a target that was not UTF-8 is stored as
// U+FFFD: laid, the link named another file under a green hit.
it.skipIf(process.platform === 'win32')(
  'an artifact whose link names U+FFFD restores nothing',
  async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), 'vx-links-fffd-'))
    made.push(ws)
    const dest = path.join(ws, 'app')
    mkdirSync(dest)
    const err = await extractArtifactStream(
      streamOf(await artifact({ links: { 'outputs/dist/l': '\uFFFD' } })),
      dest,
      ws,
      undefined,
      undefined,
      ws,
    ).then(
      () => null,
      (e: unknown) => e,
    )
    expect(String(err)).toContain('ArchiveSecurityError: archive link outputs/dist/l names U+FFFD')
    expect(lstatSync(path.join(dest, 'dist/l'), { throwIfNoEntry: false })).toBeUndefined()
  },
)

async function artifact(meta: object): Promise<Uint8Array> {
  const body = JSON.stringify({ version: 1, files: {}, ...meta })
  const parts: Uint8Array[] = []
  for await (const c of tarPack([
    { name: 'stdout', size: 0, body: '' },
    { name: '.vx-meta.json', size: Buffer.byteLength(body), body },
  ])) {
    parts.push(c)
  }
  return withSum(new Uint8Array(await new Blob(parts).arrayBuffer()))
}

it.skipIf(process.platform === 'win32')(
  'an artifact whose link leaves the workspace restores nothing',
  async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), 'vx-links-x-'))
    made.push(ws)
    const dest = path.join(ws, 'app')
    mkdirSync(dest)
    for (const target of ['../../../outside', '/etc/hosts']) {
      const err = await extractArtifactStream(
        streamOf(await artifact({ links: { 'outputs/dist/ok': 'x', 'outputs/dist/bad': target } })),
        dest,
        ws,
        undefined,
        undefined,
        ws,
      ).then(
        () => null,
        (e: unknown) => e,
      )
      expect(String(err)).toContain('ArchiveSecurityError')
      expect(lstatSync(path.join(dest, 'dist/ok'), { throwIfNoEntry: false })).toBeUndefined()
    }
  },
)

// Each link was checked alone, as text, but the kernel follows one link
// while it resolves the next: `up -> ..` and `esc -> up/../../SECRET` each
// read as inside, and `esc` landed on a file beside the workspace. A target
// is walked through the links the artifact restores, as the kernel will.
it.skipIf(process.platform === 'win32')(
  'an artifact whose link reaches out through another of its links restores nothing',
  async () => {
    const outer = mkdtempSync(path.join(os.tmpdir(), 'vx-links-chain-'))
    made.push(outer)
    const ws = path.join(outer, 'ws')
    const dest = path.join(ws, 'app')
    mkdirSync(dest, { recursive: true })
    const err = await extractArtifactStream(
      streamOf(
        await artifact({
          links: { 'outputs/dist/up': '..', 'outputs/dist/esc': 'up/../../SECRET' },
        }),
      ),
      dest,
      ws,
      undefined,
      undefined,
      ws,
    ).then(
      () => null,
      (e: unknown) => e,
    )
    expect(String(err)).toContain(
      'ArchiveSecurityError: archive link outputs/dist/esc points out of the workspace: up/../../SECRET',
    )
    expect(lstatSync(path.join(dest, 'dist/up'), { throwIfNoEntry: false })).toBeUndefined()
    expect(lstatSync(path.join(dest, 'dist/esc'), { throwIfNoEntry: false })).toBeUndefined()
  },
)

// A framework's `Current -> A` and `App -> Versions/Current/App`, and Bun's
// isolated installs, reach a file through another link of the build: refused,
// such a build was never cached.
it.skipIf(process.platform === 'win32')(
  'an artifact whose links lead through each other inside the workspace restores them all',
  async () => {
    const ws = path.join(mkdtempSync(path.join(os.tmpdir(), 'vx-links-through-')), 'ws')
    made.push(path.dirname(ws))
    const dest = path.join(ws, 'app')
    mkdirSync(dest, { recursive: true })
    // A linked package outside the workspace, as `bun link` leaves one.
    mkdirSync(path.join(dest, 'node_modules'))
    symlinkSync(os.tmpdir(), path.join(dest, 'node_modules', 'linked'))
    const links = {
      'dist/F/Versions/Current': 'A',
      'dist/F/App': 'Versions/Current/App',
      'dist/n/semver': '.bun/semver@7/semver',
      'dist/n/.bin/semver': '../semver/bin/semver.js',
      'dist/linked': '../node_modules/linked/x',
    }
    const restore = async (more: Record<string, string>): Promise<string> =>
      extractArtifactStream(
        streamOf(
          await artifact({
            links: Object.fromEntries(
              Object.entries({ ...links, ...more }).map(([k, v]) => [`outputs/${k}`, v]),
            ),
          }),
        ),
        dest,
        ws,
        undefined,
        undefined,
        ws,
      ).then(() => 'restored', String)
    expect(await restore({})).toBe('restored')
    for (const [at, to] of Object.entries(links)) expect(readlinkSync(path.join(dest, at))).toBe(to)
    rmSync(path.join(dest, 'dist'), { recursive: true })
    for (const [more, why] of [
      // Each reads as inside alone; together they step out, or into `.git`.
      [{ 'dist/a': '../..', 'dist/b': 'a/../x' }, 'dist/b points out of the workspace'],
      [{ 'dist/a': '../..', 'dist/b': 'a/.git/hooks' }, 'dist/b points into .git'],
      [{ 'dist/a': 'b/x', 'dist/b': 'a/y' }, 'starts a chain of links that loops'],
      [{ 'dist/up': '../node_modules/linked/../x' }, 'dist/up points out of the workspace'],
    ] as const)
      expect(await restore(more)).toContain(why)
    expect(existsSync(path.join(dest, 'dist'))).toBe(false)
  },
)

// A shared library's soname chain (`libu.so -> libu.so.1 -> libu.so.1.0`)
// is kept; one that loops is refused.
it.skipIf(process.platform === 'win32')(
  'an artifact with a soname chain restores it, and one with a looping chain restores nothing',
  async () => {
    const outer = mkdtempSync(path.join(os.tmpdir(), 'vx-links-soname-'))
    made.push(outer)
    const ws = path.join(outer, 'ws')
    const dest = path.join(ws, 'app')
    mkdirSync(dest, { recursive: true })
    const restore = async (links: Record<string, string>) =>
      extractArtifactStream(
        streamOf(await artifact({ links })),
        dest,
        ws,
        undefined,
        undefined,
        ws,
      ).then(
        () => null,
        (e: unknown) => e,
      )
    expect(
      await restore({
        'outputs/lib/libu.so': 'libu.so.1',
        'outputs/lib/libu.so.1': 'libu.so.1.0',
        'outputs/lib/libu.so.1.0': '../real/libu.so',
      }),
    ).toBeNull()
    expect(readlinkSync(path.join(dest, 'lib/libu.so'))).toBe('libu.so.1')
    expect(readlinkSync(path.join(dest, 'lib/libu.so.1'))).toBe('libu.so.1.0')
    rmSync(path.join(dest, 'lib'), { recursive: true })
    expect(String(await restore({ 'outputs/lib/a': 'b', 'outputs/lib/b': './a' }))).toContain(
      'ArchiveSecurityError: archive link outputs/lib/a starts a chain of links that loops',
    )
    // A chain whose next hop leaves the workspace is refused at that hop.
    expect(
      String(await restore({ 'outputs/lib/a': 'b', 'outputs/lib/b': '../../../../outside' })),
    ).toContain('ArchiveSecurityError: archive link outputs/lib/a points out of the workspace')
    expect(lstatSync(path.join(dest, 'lib/a'), { throwIfNoEntry: false })).toBeUndefined()
  },
)

// The other link may already be on disk: a committed `app/up -> ..` read
// as text was any directory, so `esc -> ../up/../OUTSIDE` passed and
// landed beside the workspace. A link on disk is followed before a `..`.
it.skipIf(process.platform === 'win32')(
  'an artifact whose link reaches out through a link on disk restores nothing',
  async () => {
    const outer = mkdtempSync(path.join(os.tmpdir(), 'vx-links-disk-'))
    made.push(outer)
    const ws = path.join(outer, 'ws')
    const dest = path.join(ws, 'app')
    mkdirSync(dest, { recursive: true })
    symlinkSync('..', path.join(dest, 'up'))
    const err = await extractArtifactStream(
      streamOf(await artifact({ links: { 'outputs/dist/esc': '../up/../OUTSIDE' } })),
      dest,
      ws,
      undefined,
      undefined,
      ws,
    ).then(
      () => null,
      (e: unknown) => e,
    )
    expect(String(err)).toContain(
      'ArchiveSecurityError: archive link outputs/dist/esc points out of the workspace: ../up/../OUTSIDE',
    )
    expect(lstatSync(path.join(dest, 'dist/esc'), { throwIfNoEntry: false })).toBeUndefined()
  },
)

// A link named as a file entry was renamed over the file just written,
// so a re-pack of the tree (planOfTree) read through it.
it.skipIf(process.platform === 'win32')(
  'an artifact with a link and a file of one name restores nothing',
  async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), 'vx-links-twice-'))
    made.push(ws)
    const dest = path.join(ws, 'app')
    mkdirSync(dest)
    const body = JSON.stringify({
      version: 1,
      files: { 'outputs/dist/k': [0o644, 0] },
      links: { 'outputs/dist/k': 'other' },
    })
    const parts: Uint8Array[] = []
    for await (const c of tarPack([
      { name: 'stdout', size: 0, body: '' },
      { name: 'outputs/dist/k', size: 5, body: 'decoy' },
      { name: '.vx-meta.json', size: Buffer.byteLength(body), body },
    ])) {
      parts.push(c)
    }
    const tar = await withSum(new Uint8Array(await new Blob(parts).arrayBuffer()))
    const err = await extractArtifactStream(streamOf(tar), dest, ws, undefined, undefined, ws).then(
      () => null,
      (e: unknown) => e,
    )
    expect(String(err)).toContain(
      'ArchiveSecurityError: archive link outputs/dist/k is also a file or directory entry',
    )
    expect(lstatSync(path.join(dest, 'dist/k'), { throwIfNoEntry: false })).toBeUndefined()
  },
)

// A link named as a directory an entry lies in: the tree's re-pack would
// read the entry through the link.
it.skipIf(process.platform === 'win32')(
  'an artifact with a link where a directory of its entries stands restores nothing',
  async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), 'vx-links-under-'))
    made.push(ws)
    const dest = path.join(ws, 'app')
    mkdirSync(dest)
    for (const file of ['outputs/dist/k/x', 'outputs/dist/k/sub/x']) {
      const body = JSON.stringify({
        version: 1,
        files: { [file]: [0o644, 0] },
        links: { 'outputs/dist/k': 'other' },
      })
      const parts: Uint8Array[] = []
      for await (const c of tarPack([
        { name: 'stdout', size: 0, body: '' },
        { name: file, size: 5, body: 'decoy' },
        { name: '.vx-meta.json', size: Buffer.byteLength(body), body },
      ])) {
        parts.push(c)
      }
      const tar = await withSum(new Uint8Array(await new Blob(parts).arrayBuffer()))
      const err = await extractArtifactStream(
        streamOf(tar),
        dest,
        ws,
        undefined,
        undefined,
        ws,
      ).then(
        () => null,
        (e: unknown) => e,
      )
      expect(String(err)).toContain(
        'ArchiveSecurityError: archive link outputs/dist/k is also a file or directory entry',
      )
      expect(lstatSync(path.join(dest, 'dist'), { throwIfNoEntry: false })).toBeUndefined()
    }
  },
)

// What the rows call a file is packed only as one: a link there is
// read through, so its target's bytes would ride the artifact.
it.skipIf(process.platform === 'win32')('a kept tree packs no link it calls a file', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vx-links-tree-'))
  made.push(dir)
  symlinkSync('/etc/hostname', path.join(dir, 'k'))
  const rows = [{ path: 'k', size: 1, mode: 0o644, mtimeMs: 0 }]
  expect(() => planOfTree(dir, '', rows, 'k1', undefined)).toThrow(
    'kept tree entry outputs/k is not a regular file',
  )
})

it.skipIf(process.platform === 'win32')(
  'a link out of the workspace through another output link fails the save',
  async () => {
    const out = await workspace(
      'rm -rf dist && mkdir -p dist && ln -s ../.. dist/up && ln -s up/../../x dist/esc',
    )
    const r = await build(out.root)
    expect(r.out + r.err).toMatch(
      /output dist\/esc is a symlink to up\/\.\.\/\.\.\/x, outside the workspace/,
    )
  },
  TIMEOUT,
)

// `packages/app/up -> ../..` is the root, so `../up/../x` lands beside it.
it.skipIf(process.platform === 'win32')(
  'a link out of the workspace through a committed link fails the save',
  async () => {
    const root = await makeWorkspace({ prefix: 'vx-links-' })
    made.push(root)
    const dir = await addProject(root, 'app', {
      config: `export default { tasks: { build: {
        exec: { command: 'rm -rf dist && mkdir -p dist && ln -s ../up/../x dist/esc', timeout: '20s' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
      } } }`,
      files: { 'src/in.txt': 'v1\n', '.gitignore': 'dist/\n' },
    })
    symlinkSync('../..', path.join(dir, 'up'))
    const git = gitIn(root)
    git('add', '-A')
    git('commit', '-q', '-m', 'init')
    const r = await build(root)
    expect(r.out + r.err).toMatch(
      /output dist\/esc is a symlink to \.\.\/up\/\.\.\/x, outside the workspace/,
    )
  },
  TIMEOUT,
)

// A tmpfs beside the disk: the only second filesystem a test reaches
// without a mount.
const otherFs =
  process.platform === 'linux' &&
  existsSync('/dev/shm') &&
  statSync('/dev/shm').dev !== statSync(os.tmpdir()).dev

it.skipIf(!otherFs)('a link restored across filesystems stays a link', async () => {
  // `.vx/tmp/` on the tmpfs, the outputs on the disk.
  const ws = mkdtempSync(path.join(os.tmpdir(), 'vx-links-fs-'))
  const staging = mkdtempSync(path.join('/dev/shm', 'vx-links-fs-'))
  made.push(ws, staging)
  mkdirSync(path.join(ws, '.vx'))
  symlinkSync(staging, path.join(ws, '.vx', 'tmp'))
  const dest = path.join(ws, 'app')
  await extractArtifactStream(
    streamOf(await artifact({ links: { 'outputs/dist/l': 'target.txt' } })),
    dest,
    ws,
    undefined,
    undefined,
    ws,
  )
  expect(readlinkSync(path.join(dest, 'dist/l'))).toBe('target.txt')
})

// Read as text, each byte that is not UTF-8 is U+FFFD: the entry held a link
// a hit laid to another name, and two such targets compared equal.
// APFS may refuse such a name.
it.skipIf(process.platform === 'win32' || process.platform === 'darwin')(
  'a link whose target is not UTF-8 fails the save and names the link',
  async () => {
    const { root, dir } = await workspace(
      'rm -rf dist && mkdir -p dist && echo a > dist/a && ln -s "$(printf \'\\377\')" dist/odd',
    )
    const r = await build(root)
    expect(r.out + r.err).toContain('output dist/odd is a symlink whose target is not valid UTF-8')
    rmSync(path.join(dir, 'dist'), { recursive: true })
    // Before: restored, the link named U+FFFD.
    expect(await ok(root)).not.toContain('1↓')
    expect(readlinkSync(path.join(dir, 'dist/odd'), 'buffer')).toEqual(Buffer.from([0xff]))
  },
  TIMEOUT,
)

it.skipIf(process.platform === 'win32')(
  'a shared library soname chain in the outputs is saved and comes back as links',
  async () => {
    const { root, dir } = await workspace(
      'rm -rf dist && mkdir -p dist && echo so > dist/libu.so.1.0 && ln -s libu.so.1.0 dist/libu.so.1 && ln -s libu.so.1 dist/libu.so',
    )
    expect(await ok(root)).toContain('local 1↑')
    rmSync(path.join(dir, 'dist'), { recursive: true })
    expect(await ok(root)).toContain('1↓')
    expect(readlinkSync(path.join(dir, 'dist/libu.so'))).toBe('libu.so.1')
    expect(readlinkSync(path.join(dir, 'dist/libu.so.1'))).toBe('libu.so.1.0')
    expect(lstatSync(path.join(dir, 'dist/libu.so.1.0')).isFile()).toBe(true)
  },
  TIMEOUT,
)

it.skipIf(process.platform === 'win32')(
  'a looping, an outward and an absolute link chain in the outputs each fail the save',
  async () => {
    for (const [hop, said] of [
      ['libu.so', /output dist\/libu\.so is a symlink to libu\.so\.1, a chain of links that loops/],
      [
        '../../../../x',
        /output dist\/libu\.so\.1 is a symlink to \.\.\/\.\.\/\.\.\/\.\.\/x, outside the workspace/,
      ],
      [
        '/etc/hostname',
        /output dist\/libu\.so\.1 is a symlink to \/etc\/hostname, an absolute path outside the workspace/,
      ],
    ] as const) {
      const { root } = await workspace(
        `rm -rf dist && mkdir -p dist && ln -s ${hop} dist/libu.so.1 && ln -s libu.so.1 dist/libu.so`,
      )
      const r = await build(root)
      expect(r.out + r.err).toMatch(said)
    }
  },
  TIMEOUT,
)

// Next 16 copies a server external package (`serverExternalPackages:
// ['esbuild']`) into `.next/node_modules` with its bin link absolute, and
// react-email's preview links its packages absolutely into the pnpm store:
// on resend/react-email 3 of 7 builds never cached, while Turbo hit.
it.skipIf(process.platform === 'win32')(
  'an absolute link into the workspace is kept relative: saved, hit, and restored to the same file',
  async () => {
    const { root, dir } = await workspace(
      'rm -rf dist && mkdir -p dist/bin dist/pkg && echo a > dist/pkg/a.txt && ln -s "$PWD/dist/pkg/a.txt" dist/bin/x && ln -s "$PWD/src" dist/src',
    )
    const first = await ok(root)
    expect(first).not.toContain('cache save failed')
    expect([
      readlinkSync(path.join(dir, 'dist/bin/x')),
      readlinkSync(path.join(dir, 'dist/src')),
    ]).toEqual(['../pkg/a.txt', '../src'])
    // The link on disk is the one the entry holds: the next run hits, with nothing to restore.
    expect(await ok(root)).not.toContain('↓')
    rmSync(path.join(dir, 'dist'), { recursive: true, force: true })
    await ok(root)
    expect(readlinkSync(path.join(dir, 'dist/bin/x'))).toBe('../pkg/a.txt')
    expect(await Bun.file(path.join(dir, 'dist/bin/x')).text()).toBe('a\n')
    expect(readlinkSync(path.join(dir, 'dist/src'))).toBe('../src')
  },
  TIMEOUT,
)

// A failed task's outputs are measured for its row only. A looping link
// there threw ELOOP from that stat, and the row said `internal error`,
// `failed (exit 1)` in 0ms, hiding the command's own exit 9.
it.skipIf(process.platform === 'win32')(
  "a failed task's looping output link keeps its own exit and says no internal error",
  async () => {
    const { root } = await workspace('mkdir -p dist && ln -s loop dist/loop; exit 9')
    const r = await build(root)
    expect([r.code, (r.out + r.err).includes('internal error'), r.out + r.err]).toEqual([
      1,
      false,
      expect.stringContaining('failed (exit 9)'),
    ])
  },
  TIMEOUT,
)

// The same for a refusal the walk of its outputs meets: a tree past
// PATH_MAX said ENAMETOOLONG and `failed (exit 1)` in 0ms.
it.skipIf(process.platform !== 'linux')(
  "a failed task's output tree past PATH_MAX keeps its own exit",
  async () => {
    const long = 'a'.repeat(200)
    const { root } = await workspace(
      `mkdir -p dist && cd dist && for i in $(seq 1 25); do mkdir ${long} && cd ${long} || break; done; exit 9`,
    )
    const r = await build(root)
    expect([r.code, (r.out + r.err).includes('failed (exit 9)')]).toEqual([1, true])
    rmSync(path.join(root, 'packages/app/dist'), { recursive: true, force: true })
  },
  TIMEOUT,
)

// With a dependant its outputs are marked for later readers, not only
// measured: the same loop failed the same way there.
it.skipIf(process.platform === 'win32')(
  'a failed task with a dependant keeps its own exit past a looping output link',
  async () => {
    const root = await makeWorkspace({ prefix: 'vx-links-' })
    made.push(root)
    await addProject(root, 'app', {
      config: `export default { tasks: {
        build: { exec: { command: 'mkdir -p dist && ln -s loop dist/loop; exit 9' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
        post: { dependsOn: ['build'], exec: { command: 'true' } },
      } }`,
      files: { 'src/in.txt': 'v1\n', '.gitignore': 'dist/\n' },
    })
    const git = gitIn(root)
    git('add', '-A')
    git('commit', '-q', '-m', 'init')
    const r = await vx(root, ['run', 'post', '--all', '--cache-dir', path.join(root, '.cache')])
    expect([r.code, (r.out + r.err).includes('failed (exit 9)')]).toEqual([1, true])
  },
  TIMEOUT,
)
