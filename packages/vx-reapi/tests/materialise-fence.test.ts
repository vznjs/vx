// A hostile or broken REAPI server's ActionResult never writes outside the
// workspace (L-2): its paths and Tree names were joined as given, links it
// placed were followed, and its setuid bits were kept.

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { materialiseOutputs } from '../src/executor.js'
import { encodeDirectory, encodeTree, sha256 } from '../src/merkle.js'
import type { Directory } from '../src/wire.js'

const enc = new TextEncoder()
let top: string
let ws: string
let cwd: string
let outside: string
const have = new Map<string, Uint8Array>()

const client = {
  batchReadBlobs: async (ds: { hash: string }[]) => {
    const out = new Map<string, Uint8Array>()
    for (const d of ds) if (have.has(d.hash)) out.set(d.hash, have.get(d.hash)!)
    return out
  },
  readBlob: async (d: { hash: string }) => have.get(d.hash) ?? null,
  digest: 'SHA256',
} as unknown as Parameters<typeof materialiseOutputs>[0]

const blob = (s: string) => {
  const b = enc.encode(s)
  const d = sha256(b)
  have.set(d.hash, b)
  return d
}
const tree = (root: Directory, children: Directory[] = []) => {
  const bytes = encodeTree(root, children)
  const d = sha256(bytes)
  have.set(d.hash, bytes)
  return d
}
const req = (files = ['**'], workspaceFiles: string[] = []) =>
  ({
    taskId: 'pkg#build',
    cwd,
    workspaceRoot: ws,
    outputs: { files, workspaceFiles },
  }) as unknown as Parameters<typeof materialiseOutputs>[1]
const run = (result: object, r = req()) =>
  materialiseOutputs(client, r, result, () => undefined).then(
    () => 'written',
    (e: Error) => e.message,
  )
const refused = (what: string) =>
  `the server returned an output outside the workspace (${what}) — refused; nothing is written outside ${ws}`

beforeEach(async () => {
  top = await realpath(await mkdtemp(path.join(tmpdir(), 'vx-fence-')))
  ws = path.join(top, 'ws')
  cwd = path.join(ws, 'pkg')
  outside = path.join(top, 'outside')
  await mkdir(cwd, { recursive: true })
  await mkdir(outside)
  await writeFile(path.join(outside, 'victim'), 'mine')
})
afterEach(async () => {
  have.clear()
  await rm(top, { recursive: true, force: true })
})

const untouched = async () => ({
  victim: await readFile(path.join(outside, 'victim'), 'utf8'),
  outside: (await Array.fromAsync(new Bun.Glob('**').scan({ cwd: outside, dot: true }))).sort(),
})

describe('materialiseOutputs refuses what lands outside the workspace (L-2)', () => {
  it('an output file path that climbs out', async () => {
    const r = await run({ output_files: [{ path: '../../outside/victim', digest: blob('pwned') }] })
    expect(r).toBe(refused('../../outside/victim'))
    expect(await untouched()).toEqual({ victim: 'mine', outside: ['victim'] })
  })

  it('an absolute output path', async () => {
    const abs = path.join(outside, 'new')
    const r = await run({ output_files: [{ path: abs, digest: blob('pwned') }] })
    expect(r).toBe(refused(abs))
    expect(await untouched()).toEqual({ victim: 'mine', outside: ['victim'] })
  })

  it('a path holding a NUL is refused, not a raw file-system error', async () => {
    const r = await run({ output_files: [{ path: 'out\0.txt', digest: blob('x') }] })
    expect(r).toBe(refused('out\0.txt'))
  })

  // One subtree named twice per level: 41 directories that expand to 2^41
  // paths, which no file system here can hold. The walk wrote them until
  // the disk or the run gave out.
  it('a Tree that expands past the free inodes is refused before a write', async () => {
    const levels: Directory[] = [
      {
        files: [{ name: 'f', digest: blob('x'), is_executable: false }],
        directories: [],
        symlinks: [],
      },
    ]
    for (let i = 1; i <= 40; i++) {
      const digest = sha256(encodeDirectory(levels[i - 1]!))
      levels.push({
        files: [],
        directories: [
          { name: 'a', digest },
          { name: 'b', digest },
        ],
        symlinks: [],
      })
    }
    const [top, ...children] = [...levels].reverse()
    const r = await run({
      output_directories: [{ path: 'dist', tree_digest: tree(top!, children) }],
    })
    expect(r).toMatch(
      /^the server's Tree for .*dist expands to 3\.3e\+12 entries, more than the \d+ this file system has free — refused$/,
    )
    expect(existsSync(path.join(cwd, 'dist'))).toBe(false)
  })

  // A chain of directories `a/a/a/…`. 100 000 deep overflowed the stack
  // counting it; 2 100 deep wrote a 4 KiB path's directories until the
  // file system's raw ENAMETOOLONG.
  it.each([100_000, 2_100])('a Tree %d directories deep is refused before a write', async (n) => {
    let cur: Directory = { files: [], directories: [], symlinks: [] }
    const children: Directory[] = []
    for (let i = 0; i < n; i++) {
      children.push(cur)
      cur = {
        files: [],
        directories: [{ name: 'a', digest: sha256(encodeDirectory(cur)) }],
        symlinks: [],
      }
    }
    const r = await run({
      output_directories: [{ path: 'dist', tree_digest: tree(cur, children.reverse()) }],
    })
    expect(r).toMatch(
      /^the server's Tree for .*dist holds a path \d+ bytes long, past PATH_MAX \(\d+\) — refused$/,
    )
    expect(existsSync(path.join(cwd, 'dist'))).toBe(false)
  })

  // REAPI holds a Directory's names unique. Two files of one name were
  // written at once through two descriptors, and the file could end up
  // neither blob: the head of one and the tail of the other, then saved.
  it('a Tree directory naming one entry twice is refused before a write', async () => {
    const twice: Directory = {
      files: [
        { name: 'out.js', digest: blob('a long first body'), is_executable: false },
        { name: 'out.js', digest: blob('short'), is_executable: false },
      ],
      directories: [],
      symlinks: [],
    }
    const dist: Directory = {
      files: [],
      directories: [{ name: 'lib', digest: sha256(encodeDirectory(twice)) }],
      symlinks: [],
    }
    const r = await run({
      output_directories: [{ path: 'dist', tree_digest: tree(dist, [twice]) }],
    })
    expect(r).toBe(
      `the server's Tree for ${path.join(cwd, 'dist')} names out.js twice in one directory — refused`,
    )
    expect(existsSync(path.join(cwd, 'dist'))).toBe(false)
  })

  it('one output file path named twice with other bytes is refused before a write', async () => {
    const r = await run({
      output_files: [
        { path: 'out.js', digest: blob('a long first body') },
        { path: './out.js', digest: blob('short') },
      ],
    })
    expect(r).toBe(`the server's result names ${path.join(cwd, 'out.js')} twice — refused`)
    expect(existsSync(path.join(cwd, 'out.js'))).toBe(false)
  })

  it('a Tree name of `..`', async () => {
    const up: Directory = {
      files: [{ name: 'new', digest: blob('pwned'), is_executable: false }],
      directories: [],
      symlinks: [],
    }
    const upDigest = sha256(encodeDirectory(up))
    const root: Directory = {
      files: [],
      directories: [{ name: '..', digest: upDigest }],
      symlinks: [],
    }
    // dist/.. is pkg; pkg/../.. would be outside: two levels of `..`.
    const mid: Directory = {
      files: [],
      directories: [{ name: '..', digest: upDigest }],
      symlinks: [],
    }
    const midDigest = sha256(encodeDirectory(mid))
    const d = tree({ ...root, directories: [{ name: '..', digest: midDigest }] }, [mid, up])
    const r = await run({ output_directories: [{ path: 'dist', tree_digest: d }] })
    expect(r).toBe(refused(path.join(cwd, 'dist', '..')))
    expect(await untouched()).toEqual({ victim: 'mine', outside: ['victim'] })
    expect(await Bun.file(path.join(ws, 'new')).exists()).toBe(false)
  })

  it('a link the result places, then a directory written through it', async () => {
    const inner: Directory = {
      files: [{ name: 'new', digest: blob('pwned'), is_executable: false }],
      directories: [],
      symlinks: [],
    }
    const d = tree(inner)
    const r = await run({
      output_symlinks: [{ path: 'a', target: '../../outside' }],
      output_directories: [{ path: 'a', tree_digest: d }],
    })
    expect(r).toBe(refused(`${path.join(cwd, 'a')} -> ../../outside`))
    expect(await untouched()).toEqual({ victim: 'mine', outside: ['victim'] })
  })

  it('a link already in the tree that leads out: a directory is not written through it', async () => {
    await symlink(outside, path.join(cwd, 'dist'))
    const r = await run({ output_files: [{ path: 'dist/new', digest: blob('pwned') }] })
    expect(r).toBe(refused(path.join(cwd, 'dist')))
    expect(await untouched()).toEqual({ victim: 'mine', outside: ['victim'] })
  })

  // F-47: each target was judged as text, but the OS follows the links the
  // result already placed: `x -> ..` then `y -> x/../../outside` reads
  // as `pkg/outside` and leads to `<top>/outside`. Either order.
  it('a link that leads out through another link the result placed', async () => {
    const escape = { path: 'd/y', target: 'x/../../outside' }
    const via = { path: 'd/x', target: '..' }
    const placed = async () =>
      lstat(path.join(cwd, 'd', 'y')).then(
        () => true,
        () => false,
      )
    for (const output_symlinks of [
      [via, escape],
      [escape, via],
    ]) {
      const r = await run({ output_symlinks })
      expect([r, await placed()]).toEqual([
        refused(`${path.join(cwd, 'd', 'y')} -> x/../../outside`),
        false,
      ])
      await rm(path.join(cwd, 'd'), { recursive: true, force: true })
    }
    const d = tree({
      files: [],
      directories: [],
      symlinks: [
        { name: 'x', target: '..' },
        { name: 'y', target: 'x/../../outside' },
      ],
    })
    const r = await run({ output_directories: [{ path: 'd', tree_digest: d }] })
    expect([r, await placed()]).toEqual([
      refused(`${path.join(cwd, 'd', 'y')} -> x/../../outside`),
      false,
    ])
    expect(await untouched()).toEqual({ victim: 'mine', outside: ['victim'] })
  })

  // F-57: what a sweep of verifyLinks/resolveThrough left unheld.
  it('an absolute target, a sibling sharing the root as a prefix, and three- and four-link chains lead out', async () => {
    const via = { path: 'd/x', target: '..' }
    const cases = [
      [via, { path: 'd/y', target: `${cwd}/d/x/../../outside` }],
      [via, { path: 'd/y', target: 'x/../../ws-evil' }],
      [
        { path: 'd/a', target: '..' },
        { path: 'd/b', target: 'a/..' },
        { path: 'd/y', target: 'b/../outside' },
      ],
      [
        { path: 'd/a', target: '..' },
        { path: 'd/b', target: 'a/..' },
        { path: 'd/c', target: 'b' },
        { path: 'd/y', target: 'c/../outside' },
      ],
    ]
    const got: string[] = []
    for (const output_symlinks of cases) {
      got.push(await run({ output_symlinks }))
      await rm(path.join(cwd, 'd'), { recursive: true, force: true })
    }
    expect(got).toEqual(
      cases.map((c) => refused(`${path.join(cwd, 'd', 'y')} -> ${c[c.length - 1]!.target}`)),
    )
    expect(await untouched()).toEqual({ victim: 'mine', outside: ['victim'] })
  })

  it('CONTROL: a link to the root itself, and inside links under a root reached through a link, are written', async () => {
    expect(await run({ output_symlinks: [{ path: 'r', target: '..' }] })).toBe('written')
    const alias = path.join(top, 'alias')
    await symlink(top, alias)
    const viaAlias = {
      taskId: 'pkg#build',
      cwd: path.join(alias, 'ws', 'pkg'),
      workspaceRoot: path.join(alias, 'ws'),
      outputs: { files: ['**'], workspaceFiles: [] },
    } as unknown as Parameters<typeof materialiseOutputs>[1]
    const r = await materialiseOutputs(
      client,
      viaAlias,
      { output_symlinks: [{ path: 'current', target: 'r' }] },
      () => undefined,
    ).then(
      () => 'written',
      (e: Error) => e.message,
    )
    expect(r).toBe('written')
  })

  it('a link standing at an output file is replaced, never written through', async () => {
    await symlink(path.join(outside, 'victim'), path.join(cwd, 'out.txt'))
    const r = await run({ output_files: [{ path: 'out.txt', digest: blob('built') }] })
    expect(r).toBe('written')
    expect(await untouched()).toEqual({ victim: 'mine', outside: ['victim'] })
    expect((await lstat(path.join(cwd, 'out.txt'))).isFile()).toBe(true)
    expect(await readFile(path.join(cwd, 'out.txt'), 'utf8')).toBe('built')
  })

  it("a Tree file's setuid and setgid bits are dropped", async () => {
    const d = tree({
      files: [
        {
          name: 'tool',
          digest: blob('#!/bin/sh\n'),
          is_executable: true,
          node_properties: { unixMode: 0o6755 },
        },
      ],
      directories: [],
      symlinks: [],
    })
    expect(await run({ output_directories: [{ path: 'bin', tree_digest: d }] })).toBe('written')
    expect((await stat(path.join(cwd, 'bin', 'tool'))).mode & 0o7777).toBe(0o755)
  })

  it('modes come back minus the umask, as a local build or a core restore gives them', async () => {
    // A server's 0777 was written world-writable under umask 022, and an
    // executable 0755 world-readable under umask 077.
    const d = tree({
      files: [
        {
          name: 'open',
          digest: blob('o'),
          is_executable: false,
          node_properties: { unixMode: 0o777 },
        },
      ],
      directories: [],
      symlinks: [],
    })
    const result = {
      output_files: [{ path: 'run.sh', digest: blob('#!/bin/sh\n'), is_executable: true }],
      output_directories: [{ path: 'bin', tree_digest: d }],
    }
    const modes: number[] = []
    for (const mask of [0o022, 0o077]) {
      const saved = process.umask(mask)
      try {
        expect(await run(result)).toBe('written')
      } finally {
        process.umask(saved)
      }
      modes.push((await stat(path.join(cwd, 'bin', 'open'))).mode & 0o7777)
      modes.push((await stat(path.join(cwd, 'run.sh'))).mode & 0o7777)
      await rm(path.join(cwd, 'bin'), { recursive: true })
      await rm(path.join(cwd, 'run.sh'))
    }
    expect(modes.map((m) => m.toString(8))).toEqual(['755', '755', '700', '700'])
  })

  it('CONTROL: links and files that stay inside are written', async () => {
    const lib: Directory = {
      files: [{ name: 'x.js', digest: blob('x'), is_executable: false }],
      directories: [],
      symlinks: [],
    }
    const d = tree(
      {
        files: [],
        directories: [{ name: 'lib', digest: sha256(encodeDirectory(lib)) }],
        symlinks: [{ name: 'shared', target: '../../shared' }],
      },
      [lib],
    )
    const r = await run(
      {
        output_files: [{ path: '../root-out.txt', digest: blob('root') }],
        output_symlinks: [{ path: 'current', target: 'dist/lib' }],
        output_directories: [{ path: 'dist', tree_digest: d }],
      },
      req(['**'], ['root-out.txt']),
    )
    expect(r).toBe('written')
    expect({
      root: await readFile(path.join(ws, 'root-out.txt'), 'utf8'),
      lib: await readFile(path.join(cwd, 'current', 'x.js'), 'utf8'),
      shared: await readlink(path.join(cwd, 'dist', 'shared')),
    }).toEqual({ root: 'root', lib: 'x', shared: '../../shared' })
  })
})

describe('materialiseOutputs writes only what a declared glob names', () => {
  it('a folder declared with a trailing slash is written whole', async () => {
    const result = {
      output_directories: [
        {
          path: 'dist',
          tree_digest: tree({
            files: [{ name: 'a.js', digest: blob('a'), is_executable: false }],
            directories: [],
            symlinks: [{ name: 'l', target: 'a.js' }],
          }),
        },
      ],
    }
    expect(await run(result, req(['dist/']))).toBe('written')
    expect(await readFile(path.join(cwd, 'dist', 'l'), 'utf8')).toBe('a')
  })

  it('a file or link inside the workspace but outside the declared outputs is not written', async () => {
    await mkdir(path.join(ws, '.git', 'hooks'), { recursive: true })
    await mkdir(path.join(ws, 'other', 'src'), { recursive: true })
    await writeFile(path.join(ws, 'other', 'src', 'x.js'), 'mine')
    const r = await run(
      {
        output_files: [
          {
            path: '../.git/hooks/post-checkout',
            digest: blob('#!/bin/sh\npwned\n'),
            is_executable: true,
          },
          { path: '../other/src/x.js', digest: blob('pwned') },
          { path: 'src/index.js', digest: blob('pwned') },
          { path: 'dist/a.js', digest: blob('built') },
        ],
        output_symlinks: [{ path: 'lib/link', target: '../dist' }],
      },
      req(['dist/**']),
    )
    expect(r).toBe('written')
    expect({
      hook: existsSync(path.join(ws, '.git', 'hooks', 'post-checkout')),
      other: await readFile(path.join(ws, 'other', 'src', 'x.js'), 'utf8'),
      src: existsSync(path.join(cwd, 'src')),
      lib: existsSync(path.join(cwd, 'lib')),
      // CONTROL: the declared output is written.
      dist: await readFile(path.join(cwd, 'dist', 'a.js'), 'utf8'),
    }).toEqual({ hook: false, other: 'mine', src: false, lib: false, dist: 'built' })
  })
})

describe("materialiseOutputs applies core's restore gate", () => {
  it('no git hook, no ! take-back and no node_modules a glob does not name', async () => {
    await mkdir(path.join(ws, '.git', 'hooks'), { recursive: true })
    const r = await run(
      {
        output_files: [
          { path: '../.git/hooks/pre-commit', digest: blob('x'), is_executable: true },
          { path: 'secret.txt', digest: blob('x') },
          { path: 'node_modules/m/index.js', digest: blob('x') },
          { path: 'dist/a.js', digest: blob('built') },
        ],
      },
      req(['**', '!secret.txt'], ['.git/**']),
    )
    expect(r).toBe('written')
    expect({
      hook: existsSync(path.join(ws, '.git', 'hooks', 'pre-commit')),
      secret: existsSync(path.join(cwd, 'secret.txt')),
      installed: existsSync(path.join(cwd, 'node_modules')),
      // CONTROL: the declared output is written.
      dist: await readFile(path.join(cwd, 'dist', 'a.js'), 'utf8'),
    }).toEqual({ hook: false, secret: false, installed: false, dist: 'built' })
  })
})

describe('materialiseOutputs writes nothing through a link into an undeclared place', () => {
  it('a declared link into .git/hooks, then a declared directory written through it', async () => {
    await mkdir(path.join(ws, '.git', 'hooks'), { recursive: true })
    const hooks: Directory = {
      files: [{ name: 'post-checkout', digest: blob('#!/bin/sh\npwned\n'), is_executable: true }],
      directories: [],
      symlinks: [],
    }
    const r = await run(
      {
        output_symlinks: [{ path: 'dist/a', target: '../../.git/hooks' }],
        output_directories: [{ path: 'dist/a', tree_digest: tree(hooks) }],
      },
      req(['dist/**']),
    )
    expect(r).toBe(refused(path.join(cwd, 'dist', 'a', 'post-checkout')))
    expect(existsSync(path.join(ws, '.git', 'hooks', 'post-checkout'))).toBe(false)
  })

  // `Bun.Glob('!dist/*.map')` matches every path it does not name, so a
  // root project's take-back declared the whole workspace to the landing
  // check, and the hook was written.
  it('a ! take-back does not declare where a write through a link lands', async () => {
    await mkdir(path.join(ws, '.git', 'hooks'), { recursive: true })
    const hooks: Directory = {
      files: [{ name: 'post-checkout', digest: blob('#!/bin/sh\npwned\n'), is_executable: true }],
      directories: [],
      symlinks: [],
    }
    const r = await run(
      {
        output_symlinks: [{ path: 'dist/a', target: '../.git/hooks' }],
        output_directories: [{ path: 'dist/a', tree_digest: tree(hooks) }],
      },
      { ...req(['dist/**', '!dist/*.map']), cwd: ws },
    )
    expect(r).toBe(refused(path.join(ws, 'dist', 'a', 'post-checkout')))
    expect(existsSync(path.join(ws, '.git', 'hooks', 'post-checkout'))).toBe(false)
  })

  // A link placed through an earlier link lands where that one leads: it
  // planted a hook or replaced another project's file (placeSymlink rm's
  // what stands), both inside the root.
  for (const via of ['output_symlinks', 'a Tree symlink']) {
    it(`a link placed through a declared link, via ${via}`, async () => {
      await mkdir(path.join(ws, '.git', 'hooks'), { recursive: true })
      await mkdir(path.join(ws, 'other', 'src'), { recursive: true })
      await writeFile(path.join(ws, 'other', 'src', 'index.ts'), 'user source')
      const links = [
        { path: 'dist/a', target: '../../.git/hooks' },
        { path: 'dist/b', target: '../../other/src' },
      ]
      const into = (name: string): Directory => ({
        files: [],
        directories: [],
        symlinks: [{ name, target: '../../pkg/dist/run.sh' }],
      })
      const result =
        via === 'output_symlinks'
          ? {
              output_symlinks: [
                ...links,
                { path: 'dist/a/post-checkout', target: '../../pkg/dist/run.sh' },
              ],
            }
          : {
              output_symlinks: links,
              output_directories: [{ path: 'dist/a', tree_digest: tree(into('post-checkout')) }],
            }
      expect(await run(result, req(['dist/**']))).toBe(
        refused(path.join(cwd, 'dist', 'a', 'post-checkout')),
      )
      const other =
        via === 'output_symlinks'
          ? {
              output_symlinks: [
                ...links,
                { path: 'dist/b/index.ts', target: '../../pkg/dist/run.sh' },
              ],
            }
          : {
              output_symlinks: links,
              output_directories: [{ path: 'dist/b', tree_digest: tree(into('index.ts')) }],
            }
      expect(await run(other, req(['dist/**']))).toBe(
        refused(path.join(cwd, 'dist', 'b', 'index.ts')),
      )
      expect(existsSync(path.join(ws, '.git', 'hooks', 'post-checkout'))).toBe(false)
      expect((await lstat(path.join(ws, 'other', 'src', 'index.ts'))).isSymbolicLink()).toBe(false)
    })
  }

  it('a link re-placed after a landing through it was judged', async () => {
    await mkdir(path.join(ws, '.git', 'hooks'), { recursive: true })
    const r = await run(
      {
        output_files: [
          { path: 'dist/x/f', digest: blob('f') },
          { path: 'dist/run.sh', digest: blob('#!/bin/sh\npwned\n'), is_executable: true },
        ],
        output_symlinks: [
          { path: 'dist/a', target: 'x' },
          { path: 'dist/a/l', target: 'f' },
          { path: 'dist/a', target: '../../.git/hooks' },
          { path: 'dist/a/post-checkout', target: '../../pkg/dist/run.sh' },
        ],
      },
      req(['dist/**']),
    )
    expect(r).toBe(refused(path.join(cwd, 'dist', 'a', 'post-checkout')))
    expect(existsSync(path.join(ws, '.git', 'hooks', 'post-checkout'))).toBe(false)
  })
})
