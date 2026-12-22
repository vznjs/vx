// Item 828's sweep of executor.ts's helpers: the command line a worker runs,
// the action's environment, output decomposition for the record, server
// logs, and materialisation. Each row fails with one line undone. The
// command line is RUN by a real shell, not compared as a string.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as grpc from '@grpc/grpc-js'
import protobuf from 'protobufjs'
import type { ExecuteRequest } from '@vzn/vx'
import { execDigestFor } from '../src/cache.js'
import { commandEnvironment, materialiseOutputs, reapiExecutor } from '../src/executor.js'
import {
  concat,
  decodeTreeWithBytes,
  encodeDirectory,
  encodeTree,
  lenField,
  sha256,
} from '../src/merkle.js'
import { ReapiClient, type Directory } from '../src/wire.js'
import { CHUNKING_SUPPORTED } from './helpers/bun-floor.js'
import { startFakeReapi, type FakeReapi } from './helpers/fake-reapi.js'

let fake: FakeReapi
let root: string
beforeAll(async () => {
  fake = await startFakeReapi()
})
afterAll(() => fake.stop())
beforeEach(async () => {
  // Canonical: the command's $PWD is compared with it.
  root = realpathSync(await mkdtemp(path.join(tmpdir(), 'vx-exec-help-')))
  await mkdir(path.join(root, 'pkg', 'src'), { recursive: true })
  await writeFile(path.join(root, 'pkg', 'src', 'in.txt'), 'in\n')
  fake.onExecute = () => ({ response: { result: { exit_code: 0 } } })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const bytes = (s: string) => new TextEncoder().encode(s)
const put = (s: string) => fake.put(bytes(s))
const D = (d: { hash: string; size_bytes: number }) => ({ hash: d.hash, sizeBytes: d.size_bytes })
const refusal = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'resolved',
    (e: Error) => e.message,
  )

/** The git blob id of `in.txt`'s bytes, as the key folded it: a digest the
 *  tree's read cannot match withholds the record. */
const IN_OID = '4935e88d323e7973308dd73cccf2837fc3c7de22'

const request = (over: Record<string, unknown> = {}): ExecuteRequest =>
  ({
    taskId: 'pkg#gen',
    workspaceRoot: root,
    cwd: path.join(root, 'pkg'),
    command: 'gen',
    forwardArgs: [],
    env: {},
    envDefine: {},
    capture: { stdout: true, stderr: true },
    onStdout: () => undefined,
    onStderr: () => undefined,
    outputs: { files: ['out.txt'], workspaceFiles: [] },
    inputs: {
      files: [{ path: 'pkg/src/in.txt', digest: IN_OID }],
      env: [],
      runtime: [],
      workspaceRuntime: [],
      upstream: [],
      configDigest: 'y',
    },
    ...over,
  }) as unknown as ExecuteRequest

async function withClient<T>(f: (client: ReapiClient, warns: string[]) => Promise<T>): Promise<T> {
  const client = new ReapiClient({ endpoint: fake.endpoint })
  try {
    return await f(client, [])
  } finally {
    client.close()
  }
}
const runOne = (req: ExecuteRequest, warns: string[] = []) =>
  withClient((client) => reapiExecutor(client, { warn: (m) => warns.push(m) }).execute(req))

const pb = new protobuf.Root()
pb.resolvePath = (_o, t) =>
  t.startsWith('google/protobuf/')
    ? path.join(
        path.dirname(
          Bun.resolveSync('protobufjs/google/protobuf/descriptor.proto', import.meta.dir),
        ),
        path.basename(t),
      )
    : path.join(import.meta.dir, '..', 'protos', t)
await pb.load('build/bazel/remote/execution/v2/remote_execution.proto')
const decoded = (type: string, hash: string) => {
  const T = pb.lookupType(`build.bazel.remote.execution.v2.${type}`)
  return T.toObject(T.decode(fake.blobs.get(hash)!)) as Record<string, unknown>
}
/** The `sh -c` script of the last Execute. */
const lastScript = (): string => {
  const call = fake.calls.filter((c) => c.method === 'Execute').at(-1)!
  const action = decoded('Action', (call.request['action_digest'] as { hash: string }).hash)
  const command = decoded('Command', (action['commandDigest'] as { hash: string }).hash)
  return (command['arguments'] as string[])[2]!
}
const sh = (script: string, cwd: string) => {
  const p = Bun.spawnSync(['/bin/sh', '-c', script], { cwd, env: { PATH: '/usr/bin:/bin' } })
  return { code: p.exitCode, out: p.stdout.toString() }
}
const PRINT = `printf '%s\\n' "$VX_ROOT" "$PATH"`

describe.if(CHUNKING_SUPPORTED)('the command line a worker runs', () => {
  it('from the project: the root is climbed to, both bin dirs lead PATH, args are quoted', async () => {
    await runOne(request({ command: PRINT, forwardArgs: ["it's", 'a b'] }))
    const { code, out } = sh(lastScript(), path.join(root, 'pkg'))
    const [vxRoot, PATH, ...args] = out.trimEnd().split('\n')
    expect(code).toBe(0)
    expect(realpathSync(vxRoot!)).toBe(root)
    expect(PATH).toBe(
      `${path.join(root, 'pkg')}/node_modules/.bin:${vxRoot}/node_modules/.bin:/usr/bin:/bin`,
    )
    expect(args).toEqual(["it's", 'a b'])
  })

  // The local executor puts the project's bin before the root's (core's
  // taskBinDirs): a worker that put the root's first ran the root's
  // version of a tool the project pins, under the same key.
  it("runs the project's own tool over the root's, as the local executor does", async () => {
    const bins = [
      path.join(root, 'node_modules', '.bin'),
      path.join(root, 'pkg', 'node_modules', '.bin'),
    ]
    for (const [i, dir] of bins.entries()) {
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, 'tool'), `#!/bin/sh\necho ${i === 0 ? 'root' : 'project'}\n`, {
        mode: 0o755,
      })
    }
    try {
      await runOne(request({ command: 'tool' }))
      expect(sh(lastScript(), path.join(root, 'pkg')).out).toBe('project\n')
    } finally {
      for (const dir of bins) await rm(path.dirname(dir), { recursive: true, force: true })
    }
  })

  // X-112: appended after it, a trailing comment took the args and the
  // worker ran the command without them, where the local executor kept them.
  it('puts the args before a trailing comment, as the local executor does', async () => {
    await runOne(request({ command: `printf '<%s>' # each arg`, forwardArgs: ["it's", 'a b'] }))
    expect(sh(lastScript(), path.join(root, 'pkg')).out).toBe("<it's><a b>")
  })

  it('from the input root: the root is $PWD, and a project dir that is not there stops it', async () => {
    await runOne(
      request({ command: PRINT, outputs: { files: [], workspaceFiles: ['node_modules/.m'] } }),
    )
    const here = sh(lastScript(), root)
    expect([here.code, here.out.split('\n')[0]]).toEqual([0, root])
    const elsewhere = await mkdtemp(path.join(tmpdir(), 'vx-exec-help-nopkg-'))
    try {
      expect(sh(lastScript(), elsewhere)).toEqual({ code: 1, out: '' })
    } finally {
      await rm(elsewhere, { recursive: true, force: true })
    }
  })
})

describe.if(CHUNKING_SUPPORTED)('a project directory with shell syntax in its name (L-7)', () => {
  it('is entered as named: the name is quoted, never run', async () => {
    // A quote in the name ended the `cd '…'` quote, and what followed ran
    // as script on the worker: `$(touch pwned)` here.
    const dir = "it's $(touch pwned) pkg"
    await mkdir(path.join(root, dir, 'src'), { recursive: true })
    await writeFile(path.join(root, dir, 'src', 'in.txt'), 'in\n')
    const base = request()
    await runOne(
      request({
        taskId: 'odd#gen',
        cwd: path.join(root, dir),
        command: 'pwd',
        outputs: { files: [], workspaceFiles: ['node_modules/.m'] },
        inputs: { ...base.inputs!, files: [{ path: `${dir}/src/in.txt`, digest: IN_OID }] },
      }),
    )
    const { code, out } = sh(lastScript(), root)
    expect({
      code,
      pwd: out.trimEnd(),
      pwned: await Bun.file(path.join(root, 'pwned')).exists(),
    }).toEqual({
      code: 0,
      pwd: path.join(root, dir),
      pwned: false,
    })
  })
})

describe('the action’s environment', () => {
  it('an unset input stays unset; a define wins over an input of its name', () => {
    const inputs = {
      ...request().inputs!,
      env: [
        { name: 'A', value: '1' },
        { name: 'UNSET', value: undefined },
        { name: 'D', value: 'from the host' },
      ],
    }
    expect(
      commandEnvironment(inputs as never, { D: 'defined' }, { A: '1', D: 'from the host' }),
    ).toEqual([
      { name: 'A', value: '1' },
      { name: 'D', value: 'defined' },
      { name: 'FORCE_COLOR', value: '1' },
    ])
  })
})

describe.if(CHUNKING_SUPPORTED)('the record’s output directories', () => {
  const file = (name: string) => ({ name, digest: put(name), is_executable: false })
  const dir = (files: string[], dirs: Record<string, Directory> = {}): Directory => ({
    files: files.map(file),
    directories: Object.entries(dirs).map(([name, d]) => ({
      name,
      digest: sha256(encodeDirectory(d)),
    })),
    symlinks: [],
  })
  const recordOf = (key: string) =>
    (
      fake.actions.get(execDigestFor(key).hash) as {
        output_directories: { path: string; tree_digest: { hash: string } }[]
      }
    ).output_directories
  const fullRecordOf = (key: string) =>
    fake.actions.get(execDigestFor(key).hash) as {
      output_directories: { path: string }[]
      output_files: { path: string; digest: { hash: string }; is_executable?: boolean }[]
      output_symlinks: { path: string; target: string }[]
    }
  const executeReturning = (dirPath: string, tree: { hash: string; size_bytes: number }) => {
    fake.onExecute = () => ({
      response: {
        result: { exit_code: 0, output_directories: [{ path: dirPath, tree_digest: D(tree) }] },
      },
    })
  }
  const run = (key: string, files: string[], warns: string[] = []) =>
    runOne(request({ cacheKey: key, outputs: { files, workspaceFiles: [] } }), warns)

  it('a literal glob is recorded whole without reading its Tree', async () => {
    const unstored = sha256(bytes('a tree nobody stored'))
    executeReturning('dist', unstored)
    const warns: string[] = []
    // The output directory is not materialised: nothing is on disk to read.
    await refusal(run('k-literal', ['dist'], warns))
    expect(warns).toEqual([])
    expect(recordOf('k-literal').map((d) => d.path)).toEqual(['pkg/dist'])
  })

  it('an unreadable Tree, or one with no root, is not recorded', async () => {
    const unstored = sha256(bytes('another tree nobody stored'))
    executeReturning('mods', unstored)
    const warns: string[] = []
    await refusal(run('k-unread', ['mods/*/gen'], warns))
    expect(warns).toContain(
      '[vx] vx-reapi: the Tree for pkg/mods is not in the store — not recorded',
    )
    expect(fake.actions.has(execDigestFor('k-unread').hash)).toBe(false)
    executeReturning('mods', fake.put(new Uint8Array()))
    await refusal(run('k-rootless', ['mods/*/gen']))
    expect(fake.actions.has(execDigestFor('k-rootless').hash)).toBe(false)
  })

  // A whole-tree capture is the working directory itself, path ''. It was
  // recorded as `pkg/`, which no decomposition matched and a graft turned
  // into a directory with an empty name (item 1040).
  it('a whole-tree capture is recorded at the project, not at `pkg/`', async () => {
    executeReturning('', fake.put(encodeTree(dir(['a.txt']), [])))
    await refusal(run('k-whole', ['*.txt']))
    expect(recordOf('k-whole').map((d) => d.path)).toEqual(['pkg'])
    executeReturning('', fake.put(encodeTree(dir(['a.txt', 'in.ts']), [])))
    await refusal(run('k-part', ['*.txt']))
    expect(fullRecordOf('k-part').output_files.map((f) => f.path)).toEqual(['pkg/a.txt'])
  })

  // Splitting a capture reads its Tree. A Read that failed there threw out
  // of the record, which is best-effort, and failed a task whose action
  // had succeeded (item 1040).
  it('a Tree read that fails while recording records nothing, and the task stands', async () => {
    executeReturning('mods', fake.put(encodeTree(dir(['g', 'src.ts']), [])))
    const planned = fake.onExecute
    fake.onExecute = (req, method) => {
      fake.fail('Read', grpc.status.DATA_LOSS, 2)
      return planned(req, method)
    }
    const warns: string[] = []
    // remoteOnly: nothing comes down, so the record's is the only Read (the
    // download's read of the same Tree starts first since F-35).
    const readFail = request({
      cacheKey: 'k-readfail',
      outputs: { files: ['mods/*.js'], workspaceFiles: [] },
      remoteOnly: true,
    })
    expect(await refusal(runOne(readFail, warns))).toBe('resolved')
    expect(fake.actions.has(execDigestFor('k-readfail').hash)).toBe(false)
    expect(warns).toEqual([
      '[vx] vx-reapi: could not read the Tree for pkg/mods (15 DATA_LOSS: injected DATA_LOSS) — not recorded',
    ])
  })

  // 2026-10-23: the batch of a split's Tree blobs failed in silence.
  it('a split whose Tree blobs cannot be batched says so and writes each', async () => {
    const gen = dir(['g'])
    executeReturning('mods', fake.put(encodeTree(dir(['src.ts'], { gen }), [gen])))
    const planned = fake.onExecute
    fake.onExecute = (req, method) => {
      fake.fail('BatchUpdateBlobs', grpc.status.DATA_LOSS, 1)
      return planned(req, method)
    }
    const warns: string[] = []
    const split = request({
      cacheKey: 'k-batchfail',
      outputs: { files: ['mods/gen/**', 'mods/*.js'], workspaceFiles: [] },
      remoteOnly: true,
    })
    expect(await refusal(runOne(split, warns))).toBe('resolved')
    expect(recordOf('k-batchfail').map((d) => d.path)).toEqual(['pkg/mods/gen'])
    expect(warns).toEqual([
      "[vx] vx-reapi: uploading pkg/mods's Tree blobs together failed (15 DATA_LOSS: injected DATA_LOSS) — writing each",
    ])
  })

  // Recorded whole, `packages` of an install carried the sources of the
  // producer's run, and a dependant read those in place of its own.
  it('a glob with a partial wildcard records what it names, and one that matches nothing no record', async () => {
    const gen = dir(['g'])
    const x1 = dir(['own.ts'], { gen })
    const y = dir([], { gen })
    const top = dir(['package.json'], { x1, y })
    executeReturning('mods', fake.put(encodeTree(top, [x1, y, gen])))
    await refusal(run('k-none', ['mods/*/none']))
    expect(fake.actions.has(execDigestFor('k-none').hash)).toBe(false)
    await refusal(run('k-partial', ['mods/x*/gen/**']))
    expect(recordOf('k-partial').map((d) => d.path)).toEqual(['pkg/mods/x1/gen'])
    expect(fullRecordOf('k-partial').output_files ?? []).toEqual([])
  })

  it('what a `!` takes back is not recorded', async () => {
    const cache = dir(['big'])
    executeReturning('dist', fake.put(encodeTree(dir(['a.js'], { cache }), [cache])))
    await refusal(run('k-back', ['dist/**', '!dist/cache/**']))
    expect(fullRecordOf('k-back').output_files.map((f) => f.path)).toEqual(['pkg/dist/a.js'])
    expect(recordOf('k-back') ?? []).toEqual([])
    expect(existsSync(path.join(root, 'pkg', 'dist', 'a.js'))).toBe(true)
    // A folder a glob matches was written whole, `!` or not.
    expect(existsSync(path.join(root, 'pkg', 'dist', 'cache'))).toBe(false)
  })

  // A replay refuses a path past PATH_MAX; splitting walked its depth by
  // recursion, and 100 000 deep overflowed the stack into a warning.
  it('a capture holding a path past PATH_MAX is not recorded', async () => {
    let cur = dir(['x'])
    const chain = [cur]
    for (let i = 0; i < 2_100; i++) chain.push((cur = dir([], { a: cur })))
    const top = chain.pop()!
    executeReturning('mods', fake.put(encodeTree(top, chain.reverse())))
    const warns: string[] = []
    const deep = request({
      cacheKey: 'k-deep',
      outputs: { files: ['mods/**'], workspaceFiles: [] },
      remoteOnly: true,
    })
    expect(await refusal(runOne(deep, warns))).toBe('resolved')
    expect(fake.actions.has(execDigestFor('k-deep').hash)).toBe(false)
    expect(warns).toEqual([
      '[vx] vx-reapi: the Tree for pkg/mods is one no restore could write — not recorded',
    ])
  })

  it('each match once, its Tree carrying every descendant, uploaded', async () => {
    const deeper = dir(['d'])
    const deep = dir([], { deeper })
    const genA = dir(['ga'], { deep })
    const genB = dir(['gb'], { deep })
    const a = dir(['own.ts'], { gen: genA })
    const b = dir(['b.ts'], { gen: genB })
    const top = dir([], { a, b })
    executeReturning('mods', fake.put(encodeTree(top, [a, b, genA, genB, deep, deeper])))
    // The decomposition's own probe fails: an upload is the safe answer.
    const planned = fake.onExecute
    fake.onExecute = (req, method) => {
      fake.fail('FindMissingBlobs', 7)
      return planned(req, method)
    }
    // Both globs collapse to `mods`; the second names the same matches again.
    await refusal(run('k-each', ['mods/*/gen/**', 'mods/*/g*/**']))
    const recorded = recordOf('k-each')
    expect(recorded.map((d) => d.path)).toEqual(['pkg/mods/a/gen', 'pkg/mods/b/gen'])
    const treeA = decodeTreeWithBytes(fake.blobs.get(recorded[0]!.tree_digest.hash)!)
    expect(treeA.children.map((c) => c.files.map((f) => f.name))).toEqual([[], ['d']])
    const record = fullRecordOf('k-each')
    expect(record.output_files ?? []).toEqual([])
    expect(record.output_symlinks ?? []).toEqual([])
  })

  // Recorded without it, every later run replayed the folder's loss as a hit.
  it('a Tree that lacks a folder it names is not recorded', async () => {
    const gen = dir(['g'], { hole: dir(['never stored in the Tree']) })
    executeReturning('mods', fake.put(encodeTree(dir(['own.ts'], { gen }), [gen])))
    await refusal(run('k-hole', ['mods/gen/**', 'mods/*.js']))
    expect(fake.actions.has(execDigestFor('k-hole').hash)).toBe(false)
  })

  // A server's Tree may name one subtree under many names. Its match's Tree
  // carried every PATH's directory, 2^depth children from a Tree of depth+1.
  // Six levels, each two links to the one below: six distinct
  // directories, 126 if each link were carried apart. Twelve wrote 4 096
  // directories to disk, and their removal outran the 5 s hook bound on a
  // loaded runner.
  it("a match's Tree carries each distinct descendant once", async () => {
    const levels = [dir(['x'])]
    for (let i = 1; i <= 6; i++) levels.push(dir([], { a: levels[i - 1]!, b: levels[i - 1]! }))
    const top = levels.at(-1)!
    executeReturning('mods', fake.put(encodeTree(dir(['own.ts'], { top }), [...levels].reverse())))
    await refusal(run('k-dag', ['mods/top/**', 'mods/*.js']))
    const recorded = recordOf('k-dag')
    expect(recorded.map((d) => d.path)).toEqual(['pkg/mods/top'])
    const tree = decodeTreeWithBytes(fake.blobs.get(recorded[0]!.tree_digest.hash)!)
    expect(tree.children.length).toBe(6)
  })

  // A parent names its child by the digest of the WORKER's bytes. A split
  // re-encoded each child with vx's encoder, which drops what it does not
  // decode (a Directory's own `node_properties`, field 5): the new Tree's
  // parent named a child it no longer carried, so the record never replayed
  // and a graft of it was missing that subtree.
  it("a match's Tree carries its children as the worker encoded them", async () => {
    const plain = dir(['d'])
    const props = lenField(5, lenField(3, new Uint8Array([8, 0xed, 0x03])))
    const deepRaw = concat([encodeDirectory(plain), props])
    const gen: Directory = {
      files: [],
      directories: [{ name: 'deep', digest: sha256(deepRaw) }],
      symlinks: [],
    }
    const genRaw = encodeDirectory(gen)
    const top: Directory = {
      files: [file('own.ts')],
      directories: [{ name: 'gen', digest: sha256(genRaw) }],
      symlinks: [],
    }
    const tree = concat([
      lenField(1, encodeDirectory(top)),
      lenField(2, genRaw),
      lenField(2, deepRaw),
    ])
    executeReturning('mods', fake.put(tree))
    await refusal(run('k-raw', ['mods/gen/**', 'mods/*.js']))
    const recorded = recordOf('k-raw')
    expect(recorded.map((d) => d.path)).toEqual(['pkg/mods/gen'])
    const split = decodeTreeWithBytes(fake.blobs.get(recorded[0]!.tree_digest.hash)!)
    expect(split.root?.directories.map((d) => d.digest.hash)).toEqual([sha256(deepRaw).hash])
    expect(split.childDigests).toEqual([sha256(deepRaw).hash])
  })

  it("the matches' Trees go up in one probe and one batch, not one round trip each", async () => {
    // Per match a probe and a Write: 100 packages cost 3.4 s through a
    // proxy adding 15 ms each way, 0.26 s batched (F-31).
    const kids = Object.fromEntries(['a', 'b', 'c'].map((n) => [n, dir([`${n}.js`])]))
    const top = dir(['own.ts'], kids)
    executeReturning('mods', fake.put(encodeTree(top, Object.values(kids))))
    const from = fake.calls.length
    await refusal(run('k-batch', ['mods/*/**/*.js']))
    const recorded = recordOf('k-batch').map((d) => d.tree_digest.hash)
    expect(recorded.length).toBe(3)
    const names = (c: (typeof fake.calls)[number]): string[] =>
      (
        (c.request['blob_digests'] ?? c.request['requests'] ?? []) as Array<{
          hash?: string
          digest?: { hash: string }
        }>
      ).map((d) => d.hash ?? d.digest!.hash)
    const touching = fake.calls
      .slice(from)
      .filter((c) => names(c).some((h) => recorded.includes(h)))
      .map((c) => `${c.method}:${names(c).filter((h) => recorded.includes(h)).length}`)
    expect(touching).toEqual(['FindMissingBlobs:3', 'BatchUpdateBlobs:3'])
    expect(recorded.every((h) => fake.blobs.has(h))).toBe(true)
  })

  // `dist/` with files, a symlink, and directories; `gen` is a file in `a` and
  // a directory in `b`, and the local glob saves both.
  const mixedDist = () => {
    const sub = dir(['chunk.js'])
    const genB = dir(['g'])
    const a = dir(['gen', 'other'])
    const b = dir([], { gen: genB })
    const top: Directory = {
      files: [
        { name: 'index.js', digest: put('index.js'), is_executable: true },
        { name: 'lib.js', digest: put('lib.js'), is_executable: false },
      ],
      directories: [
        { name: 'a', digest: sha256(encodeDirectory(a)) },
        { name: 'b', digest: sha256(encodeDirectory(b)) },
        { name: 'sub', digest: sha256(encodeDirectory(sub)) },
      ],
      symlinks: [{ name: 'link', target: 'index.js' }],
    }
    executeReturning('dist', fake.put(encodeTree(top, [a, b, genB, sub])))
  }
  const entries = (key: string) => {
    const record = fullRecordOf(key)
    return {
      directories: record.output_directories.map((d) => d.path),
      files: (record.output_files ?? []).map((f) => [
        f.path,
        f.digest.hash,
        f.is_executable === true,
      ]),
      symlinks: (record.output_symlinks ?? []).map((sl) => [sl.path, sl.target]),
    }
  }

  it('a literal last segment under a wildcard records a file match beside a directory one', async () => {
    mixedDist()
    await refusal(run('k-gen', ['dist/*/gen']))
    expect(entries('k-gen')).toEqual({
      directories: ['pkg/dist/b'],
      files: [['pkg/dist/a/gen', put('gen').hash, false]],
      symlinks: [],
    })
  })

  it('globs of several shapes record their matches together, `**` the folder whole', async () => {
    mixedDist()
    await refusal(run('k-js', ['dist/*.js', 'dist/*/gen/**']))
    expect(entries('k-js').directories).toEqual(['pkg/dist/b'])
    expect(entries('k-js').files.map((f) => f[0])).toEqual(['pkg/dist/index.js', 'pkg/dist/lib.js'])
    mixedDist()
    await refusal(run('k-star2', ['dist/*/gen', 'dist/**']))
    expect(entries('k-star2').directories).toEqual(['pkg/dist'])
  })

  it('a wildcard last segment records files and symlinks too, and a replay restores them', async () => {
    mixedDist()
    await refusal(run('k-files', ['dist/*']))
    expect(entries('k-files').directories).toEqual(['pkg/dist'])

    // The replay: no worker, and every matched entry back on disk.
    await rm(path.join(root, 'pkg', 'dist'), { recursive: true, force: true })
    let executed = 0
    fake.onExecute = () => {
      executed++
      return { response: { result: { exit_code: 0 } } }
    }
    await run('k-files', ['dist/*'])
    expect(executed).toBe(0)
    const dist = path.join(root, 'pkg', 'dist')
    expect(await readFile(path.join(dist, 'index.js'), 'utf8')).toBe('index.js')
    expect((await stat(path.join(dist, 'index.js'))).mode & 0o111).not.toBe(0)
    expect(await readFile(path.join(dist, 'lib.js'), 'utf8')).toBe('lib.js')
    expect(await readlink(path.join(dist, 'link'))).toBe('index.js')
    // Core refuses to save `dist/*` without what its folders hold, so it sees them.
    expect(await readFile(path.join(dist, 'sub', 'chunk.js'), 'utf8')).toBe('chunk.js')
    expect(await readFile(path.join(dist, 'a', 'gen'), 'utf8')).toBe('gen')
    expect(await readFile(path.join(dist, 'b', 'gen', 'g'), 'utf8')).toBe('g')
  })
})

describe.if(CHUNKING_SUPPORTED)('server logs on a failed execution', () => {
  it('only human-readable logs up to 64 KiB are read, and one that cannot be read is left out', async () => {
    const logs = {
      hidden: { digest: D(put('not for people')), human_readable: false },
      big: { digest: D(put('x'.repeat(64 * 1024 + 1))), human_readable: true },
      first: { digest: D(put('first log')), human_readable: true },
      second: { digest: D(put('second log')), human_readable: true },
    }
    fake.onExecute = () => {
      fake.fail('Read', 7) // the first log read
      return { response: { status: { code: 13, message: 'boom' }, server_logs: logs } }
    }
    const message = await refusal(runOne(request()))
    expect(message.startsWith('pkg#gen execution failed: boom\n--- server log ')).toBe(true)
    expect(message.match(/--- server log/g)?.length).toBe(1)
    expect(message).not.toMatch(/not for people|xxxx/)
  })
})

describe.if(CHUNKING_SUPPORTED)('materialising outputs', () => {
  const big = 'b'.repeat(1024 * 1024 + 1)
  const batchedHashes = () =>
    fake.calls
      .filter((c) => c.method === 'BatchReadBlobs')
      .flatMap((c) => (c.request['digests'] as { hash: string }[]).map((d) => d.hash))
  const materialise = (result: Record<string, unknown>, files = ['**']) =>
    withClient((client) =>
      materialiseOutputs(
        client,
        request({ outputs: { files, workspaceFiles: [] } }),
        result as never,
        () => undefined,
      ),
    )

  it('a file past 1 MiB is not batched; the executable bit lands; a symlink replaces a file', async () => {
    const d = put(big)
    const tool = put('#!/bin/sh')
    await mkdir(path.join(root, 'pkg'), { recursive: true })
    await writeFile(path.join(root, 'pkg', 'link'), 'stale')
    await materialise(
      {
        output_files: [
          { path: 'big.txt', digest: d, is_executable: false },
          { path: 'tool', digest: tool, is_executable: true },
        ],
        output_symlinks: [{ path: 'link', target: 'tool' }],
      },
      ['big.txt', 'tool', 'link'],
    )
    expect(batchedHashes()).not.toContain(d.hash)
    expect((await readFile(path.join(root, 'pkg', 'big.txt'), 'utf8')).length).toBe(big.length)
    expect((await stat(path.join(root, 'pkg', 'tool'))).mode & 0o777).toBe(0o755)
    expect(await readlink(path.join(root, 'pkg', 'link'))).toBe('tool')
  })

  it('a Tree: big files unbatched, the executable bit and unix mode, a symlink over a file', async () => {
    const d = put(big)
    const x = put('run me')
    const m = put('mode me')
    const top: Directory = {
      files: [
        { name: 'big.txt', digest: d, is_executable: false },
        { name: 'm', digest: m, is_executable: false, node_properties: { unixMode: 0o640 } },
        { name: 'x', digest: x, is_executable: true },
      ],
      directories: [],
      symlinks: [{ name: 'link', target: 'x' }],
    }
    await mkdir(path.join(root, 'pkg', 'dist'), { recursive: true })
    await writeFile(path.join(root, 'pkg', 'dist', 'link'), 'stale')
    await materialise(
      { output_directories: [{ path: 'dist', tree_digest: fake.put(encodeTree(top, [])) }] },
      ['dist/**'],
    )
    const at = (n: string) => path.join(root, 'pkg', 'dist', n)
    expect(batchedHashes()).not.toContain(d.hash)
    expect([(await stat(at('x'))).mode & 0o777, (await stat(at('m'))).mode & 0o777]).toEqual([
      0o755, 0o640,
    ])
    expect((await lstat(at('link'))).isSymbolicLink()).toBe(true)
  })

  // A file written over keeps its mode: a stale 0755 one left where the
  // result says "not executable" (outputs.clean: false) stayed executable,
  // and the save cached that mode.
  it('a file written over loses an executable bit the result does not carry', async () => {
    const a = put('plain a')
    const b = put('plain b')
    const top: Directory = {
      files: [{ name: 'b', digest: b, is_executable: false }],
      directories: [],
      symlinks: [],
    }
    await mkdir(path.join(root, 'pkg', 'dist'), { recursive: true })
    for (const f of ['a', 'dist/b']) {
      await writeFile(path.join(root, 'pkg', f), 'stale')
      await chmod(path.join(root, 'pkg', f), 0o755)
    }
    await materialise(
      {
        output_files: [{ path: 'a', digest: a, is_executable: false }],
        output_directories: [{ path: 'dist', tree_digest: fake.put(encodeTree(top, [])) }],
      },
      ['a', 'dist/**'],
    )
    for (const f of ['a', 'dist/b'])
      expect((await stat(path.join(root, 'pkg', f))).mode & 0o111).toBe(0)
  })

  // Size 0 was read as "an empty file" whatever the hash: a server that
  // leaves `size_bytes` unset restored every output empty, and the save
  // cached them. Only the empty blob's own digest is written unread.
  it('a size of 0 under a hash that is not the empty blob is read, never written empty', async () => {
    const body = put('the real body')
    const zero = { hash: body.hash, size_bytes: 0 }
    const top: Directory = {
      files: [{ name: 'in-tree.js', digest: zero, is_executable: false }],
      directories: [],
      symlinks: [],
    }
    const cases = [
      { output_files: [{ path: 'out.js', digest: zero, is_executable: false }] },
      { output_directories: [{ path: 'dist', tree_digest: fake.put(encodeTree(top, [])) }] },
    ]
    for (const result of cases) {
      expect(await refusal(materialise(result, ['out.js', 'dist/**']))).toContain(
        'blob integrity failure',
      )
    }
    expect(existsSync(path.join(root, 'pkg', 'out.js'))).toBe(false)
    expect(existsSync(path.join(root, 'pkg', 'dist', 'in-tree.js'))).toBe(false)
    const empty = put('')
    await materialise({ output_files: [{ path: 'out.js', digest: empty }] }, ['out.js'])
    expect(await readFile(path.join(root, 'pkg', 'out.js'), 'utf8')).toBe('')
  })

  it('under a literal capture, a missing Tree, a rootless one, a missing child and a missing file each refuse', async () => {
    const tree = (top: Directory, children: Directory[] = []) => fake.put(encodeTree(top, children))
    const child: Directory = { files: [], directories: [], symlinks: [{ name: 'l', target: 't' }] }
    const cases: [string, { hash: string; size_bytes: number }][] = [
      ['tree', sha256(bytes('no such tree'))],
      ['tree (no root directory)', fake.put(new Uint8Array())],
      [
        `${path.join(root, 'pkg', 'dist', 'sub')} (not present in the Tree blob)`,
        tree({
          files: [],
          directories: [{ name: 'sub', digest: sha256(encodeDirectory(child)) }],
          symlinks: [],
        }),
      ],
      [
        path.join(root, 'pkg', 'dist', 'gone'),
        tree({
          files: [{ name: 'gone', digest: sha256(bytes('evicted')), is_executable: false }],
          directories: [],
          symlinks: [],
        }),
      ],
    ]
    for (const [what, digest] of cases) {
      expect(
        await refusal(
          materialise({ output_directories: [{ path: 'dist', tree_digest: digest }] }, ['dist/**']),
        ),
      ).toStartWith(`pkg#gen declared output ${what} is missing from the CAS (`)
    }
  })
})
