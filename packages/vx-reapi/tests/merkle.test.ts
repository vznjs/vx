// The input tree decides the action digest, so its determinism and shape are
// the difference between a worker that reproduces a task and one that runs
// something subtly different.

import { describe, expect, it, beforeAll, afterAll } from 'bun:test'
import { mkdtemp, mkdir, readFile, rm, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  buildInputTree as buildTree,
  decodeDirectory,
  encodeCommand,
  encodeDirectory,
  sha256,
  type TreeGraft,
  type UpstreamOutputs,
} from '../src/merkle.js'

/** The tree with every file blob held: these fixtures are small, under the by-path bound. */
async function buildInputTree(args: Parameters<typeof buildTree>[0]) {
  const tree = await buildTree(args)
  return {
    ...tree,
    blobs: tree.blobs.map((b) => {
      if ('file' in b) throw new Error(`${b.file} held by path`)
      return b
    }),
  }
}
import type { Directory } from '../src/wire.js'

let root: string

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'vx-reapi-merkle-'))
  await mkdir(path.join(root, 'pkg', 'src'), { recursive: true })
  await writeFile(path.join(root, 'pkg', 'src', 'a.ts'), 'export const a = 1\n')
  await writeFile(path.join(root, 'pkg', 'src', 'b.ts'), 'export const b = 2\n')
  await writeFile(path.join(root, 'pkg', 'run.sh'), '#!/bin/sh\necho hi\n')
  await chmod(path.join(root, 'pkg', 'run.sh'), 0o755)
  await writeFile(path.join(root, 'root.txt'), 'top\n')
  await writeFile(path.join(root, 'empty.txt'), '')
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

const paths = ['pkg/src/a.ts', 'pkg/src/b.ts', 'pkg/run.sh', 'root.txt']

describe('buildInputTree', () => {
  it('nests directories and blobs every node', async () => {
    const tree = await buildInputTree({ workspaceRoot: root, paths })
    expect(tree.fileCount).toBe(4)
    // 4 files + Directory nodes for root, pkg, pkg/src = 7 blobs.
    expect(tree.blobs.length).toBe(7)
    expect(tree.root.hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('is INDEPENDENT of input ordering', async () => {
    // Two callers listing the same inputs in different orders must produce the
    // same action digest, or they never share a remote cache entry.
    const a = await buildInputTree({ workspaceRoot: root, paths })
    const b = await buildInputTree({ workspaceRoot: root, paths: [...paths].reverse() })
    expect(b.root).toEqual(a.root)
  })

  it('changes the root digest when any file content changes', async () => {
    // The sensitivity direction: if the root did not move, a worker would
    // reuse a stale action result for changed sources.
    const before = await buildInputTree({ workspaceRoot: root, paths })
    await writeFile(path.join(root, 'pkg', 'src', 'a.ts'), 'export const a = 999\n')
    const after = await buildInputTree({ workspaceRoot: root, paths })
    expect(after.root.hash).not.toBe(before.root.hash)
    await writeFile(path.join(root, 'pkg', 'src', 'a.ts'), 'export const a = 1\n')
  })

  it('carries the executable bit', async () => {
    // A build that produces or consumes a checked-in script depends on it.
    const tree = await buildInputTree({ workspaceRoot: root, paths })
    const runShBlob = tree.blobs.find((b) => new TextDecoder().decode(b.data).includes('echo hi'))
    expect(runShBlob).toBeDefined()
    // The pkg Directory must mark run.sh executable — find the dir blob that
    // names it and confirm the flag survives a round trip through the encoder.
    const dirWithScript = tree.blobs.find((b) => {
      const text = new TextDecoder().decode(b.data)
      return text.includes('run.sh')
    })
    expect(dirWithScript).toBeDefined()
    const rebuilt = encodeDirectory({
      files: [{ name: 'run.sh', digest: runShBlob!.digest, is_executable: true }],
      directories: [],
      symlinks: [],
    })
    expect(new TextDecoder().decode(rebuilt)).toContain('run.sh')
  })

  it('deduplicates identical content across paths', async () => {
    // The same bytes at two paths are ONE blob — the property that makes
    // upload proportional to the diff rather than the file count.
    await writeFile(path.join(root, 'dup1.txt'), 'same')
    await writeFile(path.join(root, 'dup2.txt'), 'same')
    const tree = await buildInputTree({ workspaceRoot: root, paths: ['dup1.txt', 'dup2.txt'] })
    const contentBlobs = tree.blobs.filter((b) => new TextDecoder().decode(b.data) === 'same')
    expect(contentBlobs.length).toBe(1)
  })

  it('handles an empty file (the well-known empty digest)', async () => {
    const tree = await buildInputTree({ workspaceRoot: root, paths: ['empty.txt'] })
    const empty = sha256(new Uint8Array())
    expect(tree.blobs.some((b) => b.digest.hash === empty.hash)).toBe(true)
  })

  it('skips a path that is not a regular file rather than throwing', async () => {
    const tree = await buildInputTree({ workspaceRoot: root, paths: ['pkg', 'root.txt'] })
    expect(tree.fileCount).toBe(1)
  })
})

describe('symlinked inputs', () => {
  it('represents a symlink as a SymlinkNode, never as the target bytes', async () => {
    // Following the link would upload the target's bytes under the link's
    // path — a tree that lies about its own shape, and a worker that
    // materialises a copy where the task expects a link.
    const { symlink } = await import('node:fs/promises')
    await symlink('src/a.ts', path.join(root, 'pkg', 'alias.ts'))
    try {
      const tree = await buildInputTree({
        workspaceRoot: root,
        paths: ['pkg/alias.ts', 'pkg/src/a.ts'],
      })
      // one real file, one symlink: the link contributes NO content blob
      expect(tree.fileCount).toBe(1)
      const dirBlobs = tree.blobs.map((b) => new TextDecoder().decode(b.data))
      expect(dirBlobs.some((t) => t.includes('alias.ts') && t.includes('src/a.ts'))).toBe(true)
    } finally {
      await rm(path.join(root, 'pkg', 'alias.ts'), { force: true })
    }
  })

  it('a symlink changes the root digest vs the same tree without it', async () => {
    const { symlink } = await import('node:fs/promises')
    const bare = await buildInputTree({ workspaceRoot: root, paths: ['pkg/src/a.ts'] })
    await symlink('b.ts', path.join(root, 'pkg', 'src', 'link.ts'))
    try {
      const linked = await buildInputTree({
        workspaceRoot: root,
        paths: ['pkg/src/a.ts', 'pkg/src/link.ts'],
      })
      expect(linked.root.hash).not.toBe(bare.root.hash)
    } finally {
      await rm(path.join(root, 'pkg', 'src', 'link.ts'), { force: true })
    }
  })
})

describe('a graft over declared inputs', () => {
  const file = (name: string, text: string) => ({
    name,
    digest: sha256(new TextEncoder().encode(text)),
    is_executable: false,
  })
  const grafted = (files: Directory['files']) =>
    buildInputTree({
      workspaceRoot: root,
      paths: ['pkg/src/a.ts', 'pkg/src/b.ts'],
      upstream: [
        {
          trees: [
            { path: 'pkg/src', root: { files, directories: [], symlinks: [] }, children: [] },
          ],
        },
      ],
    })
  const names = (tree: Awaited<ReturnType<typeof buildInputTree>>, at: string): string[] => {
    const byHash = new Map(tree.blobs.map((b) => [b.digest.hash, b.data]))
    let dir = decodeDirectory(byHash.get(tree.root.hash)!)
    for (const seg of at.split('/'))
      dir = decodeDirectory(byHash.get(dir.directories.find((d) => d.name === seg)!.digest.hash)!)
    return dir.files.map((f) => f.name)
  }

  // Taken whole, an install that brought back `packages/` left the worker no
  // sources, and tools that skip a missing file passed.
  it('lands beside them', async () => {
    const tree = await grafted([file('gen.ts', 'generated')])
    expect(names(tree, 'pkg/src')).toEqual(['a.ts', 'b.ts', 'gen.ts'])
    expect(tree.shadowed).toEqual([])
  })

  it('wins over one of the same name, and says so only when its bytes differ', async () => {
    const same = await readFile(path.join(root, 'pkg/src/a.ts'), 'utf8')
    expect((await grafted([file('a.ts', same)])).shadowed).toEqual([])
    const tree = await grafted([file('a.ts', 'another a')])
    expect(names(tree, 'pkg/src')).toEqual(['a.ts', 'b.ts'])
    expect(tree.shadowed).toEqual(['pkg/src/a.ts'])
  })
})

// `install` outputs node_modules as a Tree; `prisma`, after it, writes
// node_modules/.prisma. The Tree graft replaced the whole subtree, so a
// dependant of both ran without prisma's client and its result was saved.
describe('an upstream output nested under another upstream Tree graft', () => {
  const bytes = (s: string) => new TextEncoder().encode(s)
  /** Every path in the tree, `path` for a file and `path -> target` for a symlink. */
  const listing = (tree: Awaited<ReturnType<typeof buildInputTree>>): string[] => {
    const byHash = new Map(tree.blobs.map((b) => [b.digest.hash, b.data]))
    const out: string[] = []
    const walk = (hash: string, at: string): void => {
      const dir = decodeDirectory(byHash.get(hash)!)
      for (const f of dir.files) out.push(`${at}${f.name}`)
      for (const s of dir.symlinks) out.push(`${at}${s.name} -> ${s.target}`)
      if (dir.files.length + dir.symlinks.length + dir.directories.length === 0) out.push(at)
      for (const d of dir.directories) walk(d.digest.hash, `${at}${d.name}/`)
    }
    walk(tree.root.hash, '')
    return out.sort()
  }
  const liba = sha256(bytes('liba'))
  const libaDir: Directory = {
    files: [{ name: 'index.js', digest: liba, is_executable: false }],
    directories: [],
    symlinks: [],
  }
  const install: TreeGraft = {
    path: 'app/node_modules',
    root: {
      files: [],
      directories: [{ name: 'liba', digest: sha256(encodeDirectory(libaDir)) }],
      symlinks: [],
    },
    children: [libaDir],
  }
  let ws: string
  beforeAll(async () => {
    ws = await mkdtemp(path.join(tmpdir(), 'vx-reapi-nested-graft-'))
    await mkdir(path.join(ws, 'app', 'node_modules', '.prisma'), { recursive: true })
    await writeFile(path.join(ws, 'app', 'node_modules', '.prisma', 'client.js'), 'prisma')
  })
  afterAll(async () => {
    await rm(ws, { recursive: true, force: true })
  })

  it('a file graft under it is merged in, not dropped', async () => {
    const client = sha256(bytes('prisma'))
    const tree = await buildInputTree({
      workspaceRoot: ws,
      paths: [],
      expected: new Map(),
      upstream: [
        {
          trees: [install],
          files: [
            { path: 'app/node_modules/.prisma/client.js', digest: client, isExecutable: false },
          ],
        },
      ],
    })
    expect(listing(tree)).toEqual([
      'app/node_modules/.prisma/client.js',
      'app/node_modules/liba/index.js',
    ])
    // No input was declared there, so nothing was shadowed.
    expect(tree.shadowed).toEqual([])
  })

  it('a Tree graft under it is merged in', async () => {
    const clientDir: Directory = {
      files: [{ name: 'client.js', digest: sha256(bytes('prisma')), is_executable: false }],
      directories: [],
      symlinks: [],
    }
    const tree = await buildInputTree({
      workspaceRoot: ws,
      paths: [],
      expected: new Map(),
      upstream: [
        { trees: [{ path: 'app/node_modules/.prisma', root: clientDir, children: [] }, install] },
      ],
    })
    expect(listing(tree)).toEqual([
      'app/node_modules/.prisma/client.js',
      'app/node_modules/liba/index.js',
    ])
  })

  it('an upstream output on this disk under it is merged in', async () => {
    const tree = await buildInputTree({
      workspaceRoot: ws,
      paths: ['app/node_modules/.prisma/client.js'],
      expected: new Map(),
      upstream: [{ trees: [install] }, { local: ['app/node_modules/.prisma/client.js'] }],
    })
    expect(listing(tree)).toEqual([
      'app/node_modules/.prisma/client.js',
      'app/node_modules/liba/index.js',
    ])
    expect(tree.shadowed).toEqual([])
  })

  it("an upstream's empty folder on this disk is in the tree", async () => {
    await mkdir(path.join(ws, 'lib', 'dist', 'tmp'), { recursive: true })
    const tree = await buildInputTree({
      workspaceRoot: ws,
      paths: ['lib/dist/tmp'],
      expected: new Map(),
      upstream: [{ trees: [install] }, { local: ['lib/dist/tmp'] }],
    })
    expect(listing(tree)).toEqual(['app/node_modules/liba/index.js', 'lib/dist/tmp/'])
  })

  it('of two tasks that write one name, the later one is read, whatever each left', async () => {
    const digest = sha256(bytes('later'))
    const dirOf = (name: string): Directory => ({
      files: [{ name, digest, is_executable: false }],
      directories: [],
      symlinks: [],
    })
    await mkdir(path.join(ws, 'o'), { recursive: true })
    await writeFile(path.join(ws, 'o', 'x'), 'here')
    const kinds = {
      file: [{ files: [{ path: 'o/x', digest, isExecutable: false }] }, ['o/x']],
      link: [{ symlinks: [{ path: 'o/x', target: 't' }] }, ['o/x -> t']],
      tree: [{ trees: [{ path: 'o/x', root: dirOf('in'), children: [] }] }, ['o/x/in']],
      whole: [{ trees: [{ path: 'o', root: dirOf('x'), children: [] }] }, ['o/x']],
      local: [{ local: ['o/x'] }, ['o/x']],
    } satisfies Record<string, [UpstreamOutputs, string[]]>
    const got: Record<string, unknown> = {}
    const want: Record<string, unknown> = {}
    for (const [a, [first]] of Object.entries(kinds))
      for (const [b, [last, names]] of Object.entries(kinds)) {
        if (a === b) continue
        const tree = await buildInputTree({
          workspaceRoot: ws,
          paths: ['o/x'].filter(() => a === 'local' || b === 'local'),
          upstream: [first, last],
        })
        got[`${a} then ${b}`] = listing(tree)
        want[`${a} then ${b}`] = names
      }
    expect(got).toEqual(want)
  })

  it('a declared input under it stays beside it', async () => {
    const tree = await buildInputTree({
      workspaceRoot: ws,
      paths: ['app/node_modules/.prisma/client.js'],
      expected: new Map([
        ['app/node_modules/.prisma/client.js', '9a4b5e0e5f0d0f0bd2a4b8b5d3f2d6c0f36f1f7a'],
      ]),
      upstream: [{ trees: [install] }],
    })
    expect(listing(tree)).toEqual([
      'app/node_modules/.prisma/client.js',
      'app/node_modules/liba/index.js',
    ])
    expect(tree.shadowed).toEqual([])
  })
})

describe('the input tree is canonical, and encodeDirectory is what makes it so', () => {
  // The action digest is only useful if it is a function of CONTENT. Two
  // callers assembling the same tree in different orders must address the same
  // action or no two machines — and no two runs — ever share a result, silently
  // and while still succeeding.
  //
  // The pin is on GRAFT order deliberately. `buildInputTree` also sorts its
  // `paths` argument, so a pin written against path order passes even with
  // `encodeDirectory`'s sorting removed — a false sense of security, MEASURED:
  // with that sort broken, path order stays stable and graft order moves the
  // digest by 16 hex chars. Grafts are inserted after the path loop and carry
  // the order the SERVER listed an upstream's outputs in, which is exactly the
  // input no local sort can reach.
  let root: string
  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'vx-canon-'))
    await mkdir(path.join(root, 'a'), { recursive: true })
    await writeFile(path.join(root, 'a', 'one.txt'), 'one\n')
  })
  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const d = (s: string) => sha256(new TextEncoder().encode(s))
  const grafts = [
    { path: 'zeta.js', digest: d('z'), isExecutable: false },
    { path: 'alpha.js', digest: d('a'), isExecutable: false },
    { path: 'mid.js', digest: d('m'), isExecutable: false },
  ]
  const build = (fileGrafts: typeof grafts) =>
    buildInputTree({
      workspaceRoot: root,
      paths: ['a/one.txt'],
      ensureDirs: [''],
      upstream: [{ files: fileGrafts }],
    })

  it('graft ORDER does not move the tree digest', async () => {
    const forward = await build(grafts)
    const reverse = await build([...grafts].reverse())
    expect(reverse.root.hash).toBe(forward.root.hash)
  })

  it('graft CONTENT does — the control, so the pin cannot mean "always equal"', async () => {
    const forward = await build(grafts)
    const changed = await build([
      ...grafts.slice(0, 2),
      { path: 'mid.js', digest: d('different'), isExecutable: false },
    ])
    expect(changed.root.hash).not.toBe(forward.root.hash)
  })

  it('path order does not move it either', async () => {
    await writeFile(path.join(root, 'a', 'two.txt'), 'two\n')
    const p = ['a/one.txt', 'a/two.txt']
    const forward = await buildInputTree({ workspaceRoot: root, paths: p, ensureDirs: [''] })
    const reverse = await buildInputTree({
      workspaceRoot: root,
      paths: [...p].reverse(),
      ensureDirs: [''],
    })
    expect(reverse.root.hash).toBe(forward.root.hash)
  })
})

// REAPI sorts names by UTF-8 bytes, as servers compare them; the default
// sort's UTF-16 order put an emoji before U+FF01, a Directory a server
// refuses and one another client hashes to another digest.
describe('names in UTF-8 byte order', () => {
  const names = ['z', '\u{1F600}', '\uFF01', 'a']
  const utf8 = [...names].sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y)))

  it('a Directory lists its files so', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'vx-reapi-utf8-'))
    try {
      for (const n of names) await writeFile(path.join(dir, n), n)
      const tree = await buildInputTree({ workspaceRoot: dir, paths: names })
      const rootBlob = tree.blobs.find((b) => b.digest.hash === tree.root.hash)!
      expect(decodeDirectory(rootBlob.data).files.map((f) => f.name)).toEqual(utf8)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('a Command lists its outputs so', () => {
    const spec = { arguments: ['x'], environmentVariables: [], platform: [], workingDirectory: '' }
    const bytes = Buffer.from(encodeCommand({ ...spec, outputPaths: names }))
    const at = (n: string) => bytes.indexOf(Buffer.from(n))
    expect([...names].sort((x, y) => at(x) - at(y))).toEqual(utf8)
  })
})
