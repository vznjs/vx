// Item 827's sweep of executor.ts's run path: each row fails with one line
// of `reapiExecutor` undone. The fake (helpers/fake-reapi.ts) scripts what
// each Execute answers; its CAS holds what a worker would have uploaded.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as grpc from '@grpc/grpc-js'
import protobuf from 'protobufjs'
import { isUserError, type ExecuteRequest } from '@vzn/vx'
import { execDigestFor } from '../src/cache.js'
import { reapiExecutor } from '../src/executor.js'
import { concat, decodeDirectory, encodeDirectory, encodeTree, sha256 } from '../src/merkle.js'
import { reapi } from '../src/index.js'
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
  root = await mkdtemp(path.join(tmpdir(), 'vx-exec-sweep-'))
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
/** The declared `out.txt`, as a worker that wrote it answers: without it nothing is recorded. */
const wrote = () => ({ output_files: [{ path: 'out.txt', digest: D(put('made')) }] })

/** The git blob id of `in.txt`'s bytes, as the key folded it: a digest the
 *  tree's read cannot match withholds the record. */
const IN_OID = '4935e88d323e7973308dd73cccf2837fc3c7de22'
const PKG_OID = '089153bcb5adf57dc25f206a9dad3114c9cff80d'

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

async function withExecutor<T>(
  f: (
    run: (req: ExecuteRequest) => ReturnType<ReturnType<typeof reapiExecutor>['execute']>,
    warns: string[],
  ) => Promise<T>,
  opts: Record<string, unknown> = {},
): Promise<T> {
  const client = new ReapiClient({ endpoint: fake.endpoint })
  const warns: string[] = []
  const ex = reapiExecutor(client, { warn: (m) => warns.push(m), ...opts })
  try {
    return await f((req) => ex.execute(req), warns)
  } finally {
    client.close()
  }
}
const executes = () => fake.calls.filter((c) => c.method === 'Execute').length
/** A rejection's message. Not `expect(…).rejects`: under bun test that held a
 *  call needing gRPC I/O until its deadline (15 s here, 30 s in 823's row). */
const refusal = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'resolved',
    (e: Error) => e.message,
  )

// The Action the last Execute named, decoded by protobufjs.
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
const lastActionRoot = (): string => (lastAction()['inputRootDigest'] as { hash: string }).hash
const lastAction = () => {
  const call = fake.calls.filter((c) => c.method === 'Execute').at(-1)!
  const digest = call.request['action_digest'] as { hash: string }
  return pb
    .lookupType('build.bazel.remote.execution.v2.Action')
    .toObject(
      pb.lookupType('build.bazel.remote.execution.v2.Action').decode(fake.blobs.get(digest.hash)!),
      {
        longs: Number,
        bytes: String,
      },
    ) as Record<string, unknown>
}

describe.if(CHUNKING_SUPPORTED)('an input rewritten at the same size and mtime (F-7)', () => {
  // The executor memoised digests by (path, size, mtime) for the run, so the
  // second task shipped the OLD blob under a key naming the NEW bytes, and
  // recorded it there.
  it('ships the bytes on disk, not a digest memoised by size and mtime', async () => {
    const file = path.join(root, 'pkg', 'src', 'in.txt')
    const NEW_OID = '2c9e08fc61ee2329ddad3ff0604ecb350f8d51b1'
    await withExecutor(async (run) => {
      await utimes(file, 1_700_000_000, 1_700_000_000)
      await run(request({ cacheKey: 'k-old' }))
      const before = lastActionRoot()
      await writeFile(file, 'IN\n')
      await utimes(file, 1_700_000_000, 1_700_000_000)
      await run(
        request({
          cacheKey: 'k-new',
          inputs: { ...request().inputs, files: [{ path: 'pkg/src/in.txt', digest: NEW_OID }] },
        }),
      )
      expect(lastActionRoot()).not.toBe(before)
    })
  })
})

describe.if(CHUNKING_SUPPORTED)('the execution record', () => {
  // F-35: the outputs came down only after the logs were read, and a
  // large stdout the server kept in CAS was hashed and probed again.
  it('outputs start coming down before a CAS-held stdout is read', async () => {
    const stdout = put('x'.repeat(100_000))
    const out = put('built')
    fake.onExecute = () => ({
      response: {
        result: {
          exit_code: 0,
          stdout_digest: D(stdout),
          output_files: [{ path: 'out.txt', digest: D(out), is_executable: false }],
        },
      },
    })
    const from = fake.calls.length
    await withExecutor((run) => run(request({ cacheKey: 'k-logs' })))
    const after = fake.calls.slice(from)
    const exec = after.findIndex((c) => c.method === 'Execute')
    const order = after
      .slice(exec + 1)
      .map((c) => c.method)
      .filter((m) => m === 'Read' || m === 'BatchReadBlobs')
    expect(order).toEqual(['BatchReadBlobs', 'Read'])
    // The record names the server's stdout blob, and nothing probed for it.
    const probed = after
      .filter((c) => c.method === 'FindMissingBlobs')
      .flatMap((c) => (c.request['blob_digests'] as { hash: string }[]).map((d) => d.hash))
    expect(probed).not.toContain(stdout.hash)
    const record = fake.actions.get(execDigestFor('k-logs').hash) as {
      stdout_digest?: { hash: string }
    }
    expect(record.stdout_digest?.hash).toBe(stdout.hash)
    expect(await readFile(path.join(root, 'pkg', 'out.txt'), 'utf8')).toBe('built')
  })

  // 2026-10-23: a probe or upload of the stdout that failed was not said.
  it('a stdout it probes or uploads in vain is said', async () => {
    // Armed once the inputs are up: the next call of `method` fails.
    const failingNext = (method: string, out: string) => () => {
      fake.fail(method, grpc.status.DATA_LOSS)
      return {
        response: {
          result: { exit_code: 0, stdout_raw: bytes(out.repeat(100_000)), ...wrote() },
        },
      }
    }
    await withExecutor(async (run, warns) => {
      fake.onExecute = failingNext('FindMissingBlobs', 'y')
      await run(request({ cacheKey: 'k-probe-out' }))
      fake.onExecute = failingNext('Write', 'z')
      await run(request({ cacheKey: 'k-write-out' }))
      expect(warns).toEqual([
        expect.stringMatching(
          /^\[vx\] vx-reapi: pkg#gen's stdout probe failed \(.*\) — uploading it$/,
        ),
        expect.stringMatching(
          /^\[vx\] vx-reapi: pkg#gen's stdout upload failed \(.*\) — recorded without it$/,
        ),
      ])
    })
  })

  it('a record whose blobs exist is replayed: no Execute, stdout and outputs restored', async () => {
    const out = put('from the record')
    const stdout = put('recorded stdout')
    fake.actions.set(execDigestFor('k-hit').hash, {
      exit_code: 0,
      stdout_digest: stdout,
      output_files: [
        { path: 'pkg/out.txt', digest: out, is_executable: false },
        // Empty: no blob stored, and its size reads back as the string "0".
        { path: 'pkg/empty.txt', digest: sha256(new Uint8Array()), is_executable: false },
      ],
    })
    let printed = ''
    const before = executes()
    const res = await withExecutor((run) =>
      run(
        request({
          cacheKey: 'k-hit',
          outputs: { files: ['out.txt', 'empty.txt'], workspaceFiles: [] },
          onStdout: (c: string) => (printed += c),
        }),
      ),
    )
    expect(executes()).toBe(before)
    expect([res.exitCode, res.stdout, printed]).toEqual([0, 'recorded stdout', 'recorded stdout'])
    expect(await readFile(path.join(root, 'pkg', 'out.txt'), 'utf8')).toBe('from the record')
    expect(await readFile(path.join(root, 'pkg', 'empty.txt'), 'utf8')).toBe('')
  })

  // `platform` is not in the vx key. The record was kept under the key
  // alone, so moving `install` to an arm64 image replayed the amd64
  // worker's binaries, "once per lockfile change, ever".
  it('a record is kept per platform: another platform executes, the same one replays', async () => {
    fake.actions.set(execDigestFor('k-plat').hash, { exit_code: 0, stdout_raw: bytes('amd64') })
    fake.onExecute = () => ({ response: { result: { exit_code: 0, ...wrote() } } })
    const arm = { platform: { arch: 'arm64', OSFamily: 'Linux' } }
    const before = executes()
    const first = await withExecutor((run) => run(request({ cacheKey: 'k-plat' })), arm)
    expect([executes() - before, first.stdout]).toEqual([1, ''])
    await withExecutor((run) => run(request({ cacheKey: 'k-plat' })), arm)
    expect(executes() - before).toBe(1)
    await withExecutor((run) => run(request({ cacheKey: 'k-plat' })), {
      platform: { arch: 'amd64', OSFamily: 'Linux' },
    })
    expect(executes() - before).toBe(2)
  })

  // F-25: the record's stdout, which a server may keep in CAS, cost the
  // replay a Read of its own; asked inline, a server that honours it sends it.
  it('the record is read asking for its stdout inline', async () => {
    fake.actions.set(execDigestFor('k-inline-rec').hash, { exit_code: 0, stdout_raw: bytes('hi') })
    const mark = fake.calls.length
    const res = await withExecutor((run) => run(request({ cacheKey: 'k-inline-rec' })))
    const read = fake.calls.slice(mark).find((c) => c.method === 'GetActionResult')!.request
    expect([res.stdout, read['inline_stdout']]).toEqual(['hi', true])
  })

  it('a record with a blob gone, an unreadable record, and --force each execute', async () => {
    fake.actions.set(execDigestFor('k-gone').hash, {
      exit_code: 0,
      output_files: [
        { path: 'pkg/out.txt', digest: sha256(bytes('evicted')), is_executable: false },
      ],
    })
    await withExecutor(async (run, warns) => {
      const before = executes()
      await run(request({ cacheKey: 'k-gone' }))
      fake.fail('GetActionResult', 7) // PERMISSION_DENIED
      await run(request({ cacheKey: 'k-unreadable' }))
      // A record whose blobs cannot be checked executes, and says why.
      fake.actions.set(execDigestFor('k-unchecked').hash, {
        exit_code: 0,
        output_files: [{ path: 'pkg/out.txt', digest: put('kept'), is_executable: false }],
      })
      fake.fail('FindMissingBlobs', grpc.status.DATA_LOSS)
      await run(request({ cacheKey: 'k-unchecked' }))
      fake.actions.set(execDigestFor('k-forced').hash, { exit_code: 0 })
      await run(request({ cacheKey: 'k-forced', refresh: true }))
      expect(executes()).toBe(before + 4)
      expect(
        warns.some((w) =>
          w.startsWith('[vx] vx-reapi: pkg#gen could not read its execution record ('),
        ),
      ).toBe(true)
      expect(
        warns.filter((w) =>
          w.startsWith("[vx] vx-reapi: pkg#gen could not check its execution record's blobs ("),
        ),
      ).toHaveLength(1)
    })
  })

  // The probe checks a Tree by its own digest, not the blobs inside it, and
  // under a whole-tree capture a missing output only warned: the replay
  // succeeded with `b.txt` absent, on every run (item 1039).
  it('a replay missing a blob inside its Tree executes, whatever the capture', async () => {
    const treeBytes = encodeTree(
      {
        files: [
          { name: 'a.txt', digest: put('A'), is_executable: false },
          { name: 'b.txt', digest: sha256(bytes('evicted B')), is_executable: false },
        ],
        directories: [],
        symlinks: [],
      },
      [],
    )
    fake.actions.set(execDigestFor('k-hole').hash, {
      exit_code: 0,
      output_directories: [{ path: 'pkg', tree_digest: fake.put(treeBytes) }],
    })
    await withExecutor(async (run, warns) => {
      const before = executes()
      const res = await run(
        request({ cacheKey: 'k-hole', outputs: { files: ['*.txt'], workspaceFiles: [] } }),
      )
      expect([res.exitCode, executes() - before]).toEqual([0, 1])
      expect(
        warns.filter((w) =>
          w.startsWith('[vx] vx-reapi: pkg#gen could not replay its execution record ('),
        ),
      ).toHaveLength(1)
    })
  })

  // The probe named the outputs and not the stdout blob, and a Read of an
  // evicted blob answers "none": the replay printed nothing and core saved
  // the entry with its logs gone, on every machine that hit the record.
  it('a record whose stdout blob is gone executes', async () => {
    fake.actions.set(execDigestFor('k-stdout-gone').hash, {
      exit_code: 0,
      stdout_digest: sha256(bytes('evicted stdout')),
    })
    fake.onExecute = () => ({ response: { result: { exit_code: 0, stdout_raw: bytes('ran\n') } } })
    const before = executes()
    const res = await withExecutor((run) => run(request({ cacheKey: 'k-stdout-gone' })))
    expect([executes() - before, res.stdout]).toEqual([1, 'ran\n'])
  })

  // DATA_LOSS, not UNAVAILABLE or INTERNAL: a transient Read is retried
  // (items 919, F-1).
  it('a replay whose stdout Read fails executes instead of failing the task', async () => {
    fake.actions.set(execDigestFor('k-stdout').hash, {
      exit_code: 0,
      stdout_digest: put('recorded stdout'),
    })
    let printed = ''
    await withExecutor(async (run, warns) => {
      const before = executes()
      fake.fail('Read', grpc.status.DATA_LOSS, 1)
      const res = await refusal(
        run(request({ cacheKey: 'k-stdout', onStdout: (c: string) => (printed += c) })),
      )
      expect([res, executes() - before, printed]).toEqual(['resolved', 1, ''])
      expect(
        warns.filter((w) =>
          w.startsWith('[vx] vx-reapi: pkg#gen could not replay its execution record ('),
        ),
      ).toHaveLength(1)
    })
  })

  it('a replay that fails part-way takes back what it created, and only that', async () => {
    const tree = put('never read')
    fake.actions.set(execDigestFor('k-part').hash, {
      exit_code: 0,
      stdout_raw: bytes('recorded stdout'),
      output_files: [
        { path: 'pkg/out.txt', digest: put('replayed'), is_executable: false },
        { path: 'pkg/fresh/deep.txt', digest: put('replayed deep'), is_executable: false },
        // A whole-tree capture's record lists the inputs too; they were on
        // disk before the replay and must survive its undo.
        { path: 'pkg/src/in.txt', digest: put('in\n'), is_executable: false },
      ],
      output_directories: [{ path: 'pkg/gen', tree_digest: tree }],
    })
    let printed = ''
    await withExecutor(async (run) => {
      // The tree is the replay's first ByteStream Read, after the files landed.
      fake.fail('Read', grpc.status.DATA_LOSS, 1)
      const res = await run(
        request({
          cacheKey: 'k-part',
          outputs: { files: ['out.txt', 'fresh', 'gen'], workspaceFiles: [] },
          onStdout: (c: string) => (printed += c),
        }),
      )
      expect(res.exitCode).toBe(0)
    })
    const on = async (rel: string) => Bun.file(path.join(root, 'pkg', rel)).exists()
    expect({
      in: await readFile(path.join(root, 'pkg', 'src', 'in.txt'), 'utf8'),
      out: await on('out.txt'),
      deep: await on('fresh/deep.txt'),
      fresh: await stat(path.join(root, 'pkg', 'fresh')).then(
        () => true,
        () => false,
      ),
      printed,
    }).toEqual({ in: 'in\n', out: false, deep: false, fresh: false, printed: '' })
  })

  it('a remote-only replay restores nothing; a deferred one hands core the restore', async () => {
    const out = put('deferred bytes')
    fake.actions.set(execDigestFor('k-def').hash, {
      exit_code: 0,
      output_files: [{ path: 'pkg/out.txt', digest: out, is_executable: false }],
    })
    await withExecutor(async (run) => {
      await run(request({ cacheKey: 'k-def', remoteOnly: true }))
      expect(await Bun.file(path.join(root, 'pkg', 'out.txt')).exists()).toBe(false)
      const res = await run(request({ cacheKey: 'k-def', download: 'deferred' }))
      expect(await Bun.file(path.join(root, 'pkg', 'out.txt')).exists()).toBe(false)
      expect(res.outputs?.kind).toBe('deferred')
      await (res.outputs as { materialize: () => Promise<void> }).materialize()
      expect(await readFile(path.join(root, 'pkg', 'out.txt'), 'utf8')).toBe('deferred bytes')
    })
  })
})

describe.if(CHUNKING_SUPPORTED)('the Action it builds', () => {
  it('platform, timeout, salt and priority reach the Action and the request', async () => {
    await withExecutor(
      async (run) => {
        await run(request({ timeoutMs: 1500 }))
      },
      { platform: { OSFamily: 'linux', 'container-image': 'x' }, salt: 's1', priority: 4 },
    )
    const action = lastAction()
    expect({
      timeout: (action['timeout'] as { seconds: number }).seconds,
      salt: action['salt'],
      platform: (action['platform'] as { properties: { name: string }[] }).properties.map(
        (p) => p.name,
      ),
    }).toEqual({
      timeout: 2,
      salt: Buffer.from('s1').toString('base64'),
      platform: ['OSFamily', 'container-image'],
    })
    const req = fake.calls.filter((c) => c.method === 'Execute').at(-1)!.request
    expect((req['execution_policy'] as { priority: number }).priority).toBe(4)
  })

  it('the reapi() plugin hands its platform and execute timeout to the executor', async () => {
    fake.caps.execEnabled = true
    let release!: () => void
    fake.onExecute = () => ({
      stages: ['EXECUTING'],
      hold: new Promise<void>((r) => {
        release = r
      }),
    })
    const p = reapi({
      endpoint: fake.endpoint,
      execute: true,
      platform: { pool: 'p1' },
      executeTimeoutMs: 200,
    })
    const ex = (await p.executor!({ warn: () => undefined } as never))!
    try {
      const refused = await ex.execute(request()).then(
        () => 'resolved',
        (e: Error) => e.message,
      )
      expect(refused).toContain('was still executing 200ms after the worker started it')
      expect(
        (lastAction()['platform'] as { properties: { name: string; value: string }[] }).properties,
      ).toEqual([{ name: 'pool', value: 'p1' }])
    } finally {
      release()
      await p.teardown?.()
    }
  })
})

describe.if(CHUNKING_SUPPORTED)('what the response means', () => {
  it('an operation error, a failed status with its logs, and a response with no result each refuse', async () => {
    const log = put('worker said no')
    await withExecutor(async (run) => {
      fake.onExecute = () => ({
        response: { status: { code: 13, message: 'boom' }, message: 'why', serverLogs: {} },
      })
      expect(await refusal(run(request()))).toContain('pkg#gen execution failed: boom — why')
      fake.onExecute = () => ({
        response: {
          status: { code: 13, message: 'boom' },
          server_logs: { worker: { digest: D(log), human_readable: true } },
        },
      })
      expect(await refusal(run(request()))).toContain('--- server log worker ---\nworker said no')
      fake.onExecute = () => ({ response: { message: 'nothing' } })
      expect(await refusal(run(request()))).toContain('pkg#gen returned no ActionResult: nothing')
    })
  })

  // F-48: a worker that hit its timeout answers DEADLINE_EXCEEDED WITH the
  // partial result; the task failed showing none of what the command printed.
  it('a failed status still delivers the partial stdout and stderr it carries', async () => {
    fake.onExecute = () => ({
      response: {
        status: { code: 4, message: 'timed out' },
        result: { exit_code: 137, stdout_raw: bytes('half'), stderr_digest: D(put('stuck')) },
      },
    })
    let out = ''
    let err = ''
    await withExecutor(async (run) => {
      const refused = await refusal(
        run(request({ onStdout: (c: string) => (out += c), onStderr: (c: string) => (err += c) })),
      )
      expect([refused, out, err]).toEqual(['pkg#gen execution failed: timed out', 'half', 'stuck'])
    })
  })

  // F-57: the partial logs are read best effort; one that failed its read
  // replaced the execution's own failure with a read error.
  it('a failed status whose partial logs cannot be read still refuses with the execution failure', async () => {
    // Bytes that do not hash to their digest: a read that throws.
    const lie = put('the real bytes')
    fake.blobs.set(lie.hash, bytes('a forged copy!'))
    const gone = D(lie)
    for (const result of [
      { exit_code: 137, stdout_digest: gone },
      { exit_code: 137, stderr_digest: gone },
    ]) {
      fake.onExecute = () => ({ response: { status: { code: 4, message: 'timed out' }, result } })
      await withExecutor(async (run, warns) => {
        expect(await refusal(run(request()))).toBe('pkg#gen execution failed: timed out')
        // Read in vain, and said (2026-10-23: no fault is silent).
        expect(warns).toEqual([
          expect.stringMatching(/^\[vx\] vx-reapi: pkg#gen's std(out|err) could not be read \(/),
        ])
      })
    }
  })

  it('a server log that cannot be read is said, and the failure still refuses', async () => {
    const lie = put('the real log')
    fake.blobs.set(lie.hash, bytes('a forged log!'))
    fake.onExecute = () => ({
      response: {
        status: { code: 13, message: 'boom' },
        server_logs: { worker: { digest: D(lie), human_readable: true } },
      },
    })
    await withExecutor(async (run, warns) => {
      expect(await refusal(run(request()))).toBe('pkg#gen execution failed: boom')
      expect(warns).toEqual([
        expect.stringMatching(/^\[vx\] vx-reapi: the server log worker could not be read \(/),
      ])
    })
  })

  it('stdout and stderr are delivered even when capture keeps no copy; the worker is reported', async () => {
    fake.onExecute = () => ({
      response: {
        result: {
          exit_code: 3,
          stdout_raw: bytes('out'),
          stderr_digest: D(put('err')),
          execution_metadata: { worker: 'w-9' },
        },
      },
    })
    let out = ''
    let err = ''
    const res = await withExecutor((run) =>
      run(
        request({
          capture: { stdout: false, stderr: false },
          onStdout: (c: string) => (out += c),
          onStderr: (c: string) => (err += c),
        }),
      ),
    )
    expect([res.exitCode, res.stdout, res.stderr, out, err, res.where]).toEqual([
      3,
      '',
      '',
      'out',
      'err',
      'w-9',
    ])
  })

  it('a success is recorded under the key, paths workspace-relative, with its stdout', async () => {
    const out = put('made')
    fake.onExecute = () => ({
      response: {
        result: {
          exit_code: 0,
          stdout_raw: bytes('said'),
          output_files: [{ path: 'out.txt', digest: D(out) }],
        },
      },
    })
    await withExecutor((run) => run(request({ cacheKey: 'k-rec' })))
    const record = fake.actions.get(execDigestFor('k-rec').hash) as {
      output_files: { path: string }[]
      stdout_raw?: Uint8Array
      stdout_digest?: { hash: string }
    }
    expect(record.output_files.map((f) => f.path)).toEqual(['pkg/out.txt'])
    // Small stdout rides the record inline; past 64 KiB it is a CAS blob (F-27).
    expect([
      new TextDecoder().decode(record.stdout_raw),
      record.stdout_digest ?? undefined,
    ]).toEqual(['said', undefined])
    const big = 'x'.repeat(64 * 1024 + 1)
    fake.onExecute = () => ({
      response: { result: { exit_code: 0, stdout_raw: bytes(big), ...wrote() } },
    })
    await withExecutor((run) => run(request({ cacheKey: 'k-rec-big' })))
    const bigRecord = fake.actions.get(execDigestFor('k-rec-big').hash) as {
      stdout_raw?: Uint8Array
      stdout_digest?: { hash: string }
    }
    expect([bigRecord.stdout_raw?.length ?? 0, bigRecord.stdout_digest?.hash]).toEqual([
      0,
      sha256(bytes(big)).hash,
    ])
  })

  // F-27: the record's round trips all ran before the first output byte.
  it('the record is written while the outputs come down', async () => {
    const out = put('made')
    fake.onExecute = () => ({
      response: { result: { exit_code: 0, output_files: [{ path: 'out.txt', digest: D(out) }] } },
    })
    const proto = ReapiClient.prototype
    const [update, batchRead] = [proto.updateActionResult, proto.batchReadBlobs]
    let reading = false
    let overlapped: boolean | undefined
    proto.batchReadBlobs = function (this: ReapiClient, ...a: Parameters<typeof batchRead>) {
      reading = true
      return batchRead.apply(this, a)
    }
    proto.updateActionResult = async function (this: ReapiClient, ...a: Parameters<typeof update>) {
      const until = Date.now() + 1000
      while (!reading && Date.now() < until) await Bun.sleep(5)
      overlapped ??= reading
      return update.apply(this, a)
    }
    try {
      await withExecutor((run) => run(request({ cacheKey: 'k-overlap' })))
    } finally {
      proto.updateActionResult = update
      proto.batchReadBlobs = batchRead
    }
    expect([overlapped, fake.actions.has(execDigestFor('k-overlap').hash)]).toEqual([true, true])
  })

  // The tree is read after the key was taken. An input edited in between
  // ran as this action and its outputs were recorded under the old key:
  // restored, the next run on any machine replayed the edited outputs
  // (item 1037).
  it('an input whose bytes moved since the key was taken runs, but is not recorded under it', async () => {
    const out = put('made')
    fake.onExecute = () => ({
      response: { result: { exit_code: 0, output_files: [{ path: 'out.txt', digest: D(out) }] } },
    })
    await writeFile(path.join(root, 'pkg', 'src', 'in.txt'), 'EDITED\n')
    await withExecutor(async (run, warns) => {
      expect((await run(request({ cacheKey: 'k-moved' }))).exitCode).toBe(0)
      expect(warns).toEqual([
        '[vx] vx-reapi: pkg#gen: `pkg/src/in.txt` changed after its key was taken — the execution is not recorded under it',
      ])
    })
    expect(fake.actions.has(execDigestFor('k-moved').hash)).toBe(false)
    // Gone since the key saw it is the same: the key describes a file the
    // tree lacks.
    await rm(path.join(root, 'pkg', 'src', 'in.txt'))
    await withExecutor((run) => run(request({ cacheKey: 'k-vanished' })))
    expect(fake.actions.has(execDigestFor('k-vanished').hash)).toBe(false)
    // So is a file that is now a directory: it was left out of the tree in
    // silence, and the execution recorded under a key naming the file.
    await mkdir(path.join(root, 'pkg', 'src', 'in.txt'))
    await withExecutor((run) => run(request({ cacheKey: 'k-now-a-dir' })))
    expect(fake.actions.has(execDigestFor('k-now-a-dir').hash)).toBe(false)
    await rm(path.join(root, 'pkg', 'src', 'in.txt'), { recursive: true })
    // CONTROL: the keyed bytes back, the record is written.
    await writeFile(path.join(root, 'pkg', 'src', 'in.txt'), 'in\n')
    await withExecutor((run) => run(request({ cacheKey: 'k-keyed' })))
    expect(fake.actions.has(execDigestFor('k-keyed').hash)).toBe(true)
  })

  // Core keys no package file: the project's package.json is in the input
  // root as an input the key listed (the lockfile plugin adds it), held to
  // that digest like any other (item 1037), and not otherwise.
  it("the project's package.json is in the input root only as a listed input", async () => {
    await writeFile(path.join(root, 'pkg', 'package.json'), '{"type":"module"}\n')
    fake.onExecute = () => ({ response: { result: { exit_code: 0, ...wrote() } } })
    const base = request()
    await withExecutor((run) => run(request({ cacheKey: 'k-nopkg' })))
    expect(inputRoot().has('pkg/package.json')).toBe(false)
    const withPkg = (digest: string, cacheKey: string) =>
      request({
        cacheKey,
        inputs: {
          ...base.inputs!,
          files: [...base.inputs!.files, { path: 'pkg/package.json', digest }],
        },
      })
    await withExecutor((run) => run(withPkg(PKG_OID, 'k-pkg')))
    expect(inputRoot().get('pkg/package.json')).toEqual(
      expect.objectContaining({ name: 'package.json' }),
    )
    expect(fake.actions.has(execDigestFor('k-pkg').hash)).toBe(true)
    // A package.json edited since the key: run, not recorded.
    await withExecutor((run) => run(withPkg(IN_OID, 'k-pkg-moved')))
    expect(fake.actions.has(execDigestFor('k-pkg-moved').hash)).toBe(false)
  })
})

describe.if(CHUNKING_SUPPORTED)('upstream outputs', () => {
  const upstream = (over: Record<string, unknown>) => ({
    taskId: 'lib#build',
    hash: 'up-key',
    outputs: ['lib/dist/a.js'],
    ...over,
  })

  it('outputs on disk go in the tree; a partial set warns and uses what is here', async () => {
    await mkdir(path.join(root, 'lib', 'dist'), { recursive: true })
    await writeFile(path.join(root, 'lib', 'dist', 'a.js'), 'a')
    await withExecutor(async (run, warns) => {
      const base = request()
      await run(
        request({
          inputs: {
            ...base.inputs!,
            upstream: [upstream({ outputs: ['lib/dist/a.js', 'lib/dist/b.js'] })],
          },
        }),
      )
      expect(warns).toContain(
        '[vx] vx-reapi: lib#build has 1 output recorded but missing on disk — grafting is not possible for a partial set, using what is here',
      )
    })
  })

  it('a remote upstream grafts from its record; an evicted blob or tree refuses', async () => {
    const a = put('remote a')
    fake.actions.set(execDigestFor('up-key').hash, {
      exit_code: 0,
      output_files: [{ path: 'lib/dist/a.js', digest: a, is_executable: true }],
    })
    await withExecutor(async (run) => {
      const base = request()
      const withUp = (hash: string) =>
        request({ inputs: { ...base.inputs!, upstream: [upstream({ hash })] } })
      await run(withUp('up-key'))
      fake.actions.set(execDigestFor('up-gone').hash, {
        exit_code: 0,
        output_files: [
          { path: 'lib/dist/a.js', digest: sha256(bytes('evicted')), is_executable: false },
        ],
      })
      expect(await refusal(run(withUp('up-gone')))).toContain(
        'upstream lib#build outputs evicted from the remote store (1 blob) and never materialised locally',
      )
    })
  })

  it('remote upstreams are read at once, not one after another', async () => {
    // In sequence each upstream's record read and probe waited on the one
    // before: 8 upstreams cost 681 ms through a 15 ms proxy, 234 at once (F-30).
    const keys = ['up-0', 'up-1', 'up-2'].map((hash, i) => {
      fake.actions.set(execDigestFor(hash).hash, {
        exit_code: 0,
        output_files: [{ path: `lib/dist/${i}.js`, digest: put(`r${i}`), is_executable: false }],
      })
      return execDigestFor(hash).hash
    })
    await withExecutor(async (run) => {
      const base = request()
      const ups = ['up-0', 'up-1', 'up-2'].map((hash, i) =>
        upstream({ taskId: `lib#b${i}`, hash, outputs: [] }),
      )
      const from = fake.calls.length
      await run(request({ inputs: { ...base.inputs!, upstream: ups } }))
      const calls = fake.calls.slice(from)
      const reads = calls.flatMap((c, i) =>
        c.method === 'GetActionResult' &&
        keys.includes((c.request['action_digest'] as { hash: string }).hash)
          ? [i]
          : [],
      )
      const firstProbe = calls.findIndex((c) => c.method === 'FindMissingBlobs')
      expect({ reads: reads.length, beforeProbe: reads.every((i) => i < firstProbe) }).toEqual({
        reads: 3,
        beforeProbe: true,
      })
      expect([0, 1, 2].map((i) => inputRoot().has(`lib/dist/${i}.js`))).toEqual([true, true, true])
    })
  })

  it('a grafted upstream Tree whose child bytes are not ours still ships a whole input root', async () => {
    const file = { name: 'f', digest: sha256(new Uint8Array()), is_executable: false }
    const raw = concat([
      encodeDirectory({ files: [], directories: [], symlinks: [{ name: 'l', target: 't' }] }),
      encodeDirectory({ files: [file], directories: [], symlinks: [] }),
    ])
    const treeRoot: Directory = {
      files: [],
      directories: [{ name: 'sub', digest: sha256(raw) }],
      symlinks: [],
    }
    const treeBlob = concat([encodeTree(treeRoot, []), new Uint8Array([0x12, raw.length]), raw])
    const tree = fake.put(treeBlob)
    fake.actions.set(execDigestFor('up-tree').hash, {
      exit_code: 0,
      output_directories: [{ path: 'lib/dist', tree_digest: tree }],
    })
    await withExecutor(async (run) => {
      const base = request()
      await run(
        request({
          inputs: { ...base.inputs!, upstream: [upstream({ hash: 'up-tree', outputs: [] })] },
        }),
      )
    })
    const action = lastAction() as { inputRootDigest: { hash: string } }
    const missing: string[] = []
    const walk = (hash: string, at: string) => {
      const data = fake.blobs.get(hash)
      if (data === undefined) return void missing.push(at)
      for (const d of decodeDirectory(data).directories) walk(d.digest.hash, `${at}/${d.name}`)
    }
    walk(action.inputRootDigest.hash, '')
    expect(missing).toEqual([])
  })

  // A deferred upstream core will not save (--no-cache, a read-only policy
  // with --cache-download=none) left no record under its key and no files
  // here, so its dependant shipped without its outputs and exited 0.
  const deferredUnsaved = async (
    run: (req: ExecuteRequest) => ReturnType<ReturnType<typeof reapiExecutor>['execute']>,
    key: string,
    unsaved = true,
  ) => {
    const built = put('upstream bytes')
    fake.onExecute = () => ({
      response: {
        result: { exit_code: 0, output_files: [{ path: 'out.txt', digest: D(built) }] },
      },
    })
    await run(request({ cacheKey: key, unsaved, download: 'deferred' }))
    fake.onExecute = () => ({ response: { result: { exit_code: 0 } } })
    const base = request()
    return run(
      request({
        taskId: 'pkg#use',
        cacheKey: 'k-down',
        unsaved: true,
        outputs: { files: [], workspaceFiles: [] },
        inputs: {
          ...base.inputs!,
          upstream: [{ taskId: 'pkg#gen', hash: key, outputs: [] }],
        },
      }),
    )
  }

  it('a deferred upstream core will not save grafts from this run, never under its key', async () => {
    await withExecutor(async (run) => {
      expect((await deferredUnsaved(run, 'k-up-unsaved')).exitCode).toBe(0)
    })
    expect(await exists('pkg/out.txt')).toBe(false)
    expect(inputRoot().has('pkg/out.txt')).toBe(true)
    expect(fake.actions.has(execDigestFor('k-up-unsaved').hash)).toBe(false)
    // A later run's executor knows nothing of it: the key still executes.
    const before = executes()
    await withExecutor((run) => run(request({ cacheKey: 'k-up-unsaved' })))
    expect(executes() - before).toBe(1)
  })

  it('a deferred upstream core saves grafts from its key', async () => {
    await withExecutor(async (run) => {
      expect((await deferredUnsaved(run, 'k-up-saved', false)).exitCode).toBe(0)
    })
    expect(inputRoot().has('pkg/out.txt')).toBe(true)
    expect(fake.actions.has(execDigestFor('k-up-saved').hash)).toBe(true)
  })

  // A read-only key cannot write the action cache. The dependant was refused
  // on such a pool, or, where the producer had nothing on this disk, was
  // built without its files and saved.
  it('an upstream whose record could not be written is still grafted', async () => {
    fake.fail('UpdateActionResult', grpc.status.PERMISSION_DENIED, 1)
    await withExecutor(async (run) => {
      expect(await refusal(deferredUnsaved(run, 'k-up-unrecorded'))).toBe('resolved')
      expect(inputRoot().has('pkg/out.txt')).toBe(true)
    })
  })

  it('an upstream whose recorded outputs are gone, with no record, refuses', async () => {
    await withExecutor(async (run) => {
      const base = request()
      expect(
        await refusal(
          run(request({ inputs: { ...base.inputs!, upstream: [upstream({ hash: 'up-none' })] } })),
        ),
      ).toContain('upstream lib#build outputs are neither on this machine nor in the remote store')
    })
  })
})

describe.if(CHUNKING_SUPPORTED)('materialising an output directory', () => {
  it('a Tree whose child bytes are not ours materialises whole', async () => {
    const data = put('deep')
    const raw = concat([
      encodeDirectory({ files: [], directories: [], symlinks: [{ name: 'l', target: 't' }] }),
      encodeDirectory({
        files: [{ name: 'f.txt', digest: data, is_executable: false }],
        directories: [],
        symlinks: [],
      }),
    ])
    const treeRoot: Directory = {
      files: [],
      directories: [{ name: 'sub', digest: sha256(raw) }],
      symlinks: [],
    }
    const tree = fake.put(
      concat([encodeTree(treeRoot, []), new Uint8Array([0x12, raw.length]), raw]),
    )
    fake.onExecute = () => ({
      response: {
        result: { exit_code: 0, output_directories: [{ path: 'dist', tree_digest: D(tree) }] },
      },
    })
    await withExecutor((run) =>
      run(request({ outputs: { files: ['dist/**'], workspaceFiles: [] } })),
    )
    expect(await readFile(path.join(root, 'pkg', 'dist', 'sub', 'f.txt'), 'utf8')).toBe('deep')
  })
})

const lastCommand = () => {
  const action = lastAction() as { commandDigest: { hash: string } }
  const T = pb.lookupType('build.bazel.remote.execution.v2.Command')
  return T.toObject(T.decode(fake.blobs.get(action.commandDigest.hash)!)) as Record<string, unknown>
}
/** Every entry of the last Execute's input root, by path. */
const inputRoot = () => {
  const action = lastAction() as { inputRootDigest: { hash: string } }
  const entries = new Map<string, { is_executable: boolean } | { target: string } | 'dir'>()
  const walk = (hash: string, at: string) => {
    // An empty Directory is the empty blob, which the spec says is never uploaded.
    const dir = decodeDirectory(fake.blobs.get(hash) ?? new Uint8Array())
    for (const f of dir.files) entries.set(at + f.name, f)
    for (const sl of dir.symlinks) entries.set(at + sl.name, { target: sl.target })
    for (const d of dir.directories) {
      entries.set(at + d.name, 'dir')
      walk(d.digest.hash, `${at}${d.name}/`)
    }
  }
  walk(action.inputRootDigest.hash, '')
  return entries
}
const exists = (rel: string) =>
  readFile(path.join(root, rel)).then(
    () => true,
    () => false,
  )

describe.if(CHUNKING_SUPPORTED)('the sources of the tasks its key folds', () => {
  // `git hash-object` of 'icon\n'.
  const ICON_OID = '1dfdf561597d008a7c222a770d87760bb5ea68bb'
  const library = [{ path: 'icons/src/i.svg', digest: ICON_OID }]
  const using = (over: Record<string, unknown> = {}, files: readonly unknown[] = library) => {
    const base = request()
    return request({
      inputs: { ...base.inputs!, folded: [{ taskId: 'icons#build', files }] },
      ...over,
    })
  }
  beforeEach(async () => {
    await mkdir(path.join(root, 'icons', 'src'), { recursive: true })
    await writeFile(path.join(root, 'icons', 'src', 'i.svg'), 'icon\n')
    fake.onExecute = () => ({ response: { result: { exit_code: 0, ...wrote() } } })
  })

  it("lie beside the task's own, and an upstream's output wins over one", async () => {
    await writeFile(path.join(root, 'icons', 'src', 'gen.ts'), 'built')
    await withExecutor(async (run) => {
      await run(using({ cacheKey: 'k-lib' }))
      expect([...inputRoot().keys()].filter((k) => k.includes('.')).sort()).toEqual([
        'icons/src/i.svg',
        'pkg/src/in.txt',
      ])
      expect(fake.actions.has(execDigestFor('k-lib').hash)).toBe(true)
      const base = using()
      await run({
        ...base,
        inputs: {
          ...base.inputs!,
          upstream: [{ taskId: 'icons#build', hash: 'u', outputs: ['icons/src/gen.ts'] }],
        },
      } as ExecuteRequest)
      expect(inputRoot().has('icons/src/gen.ts')).toBe(true)
      expect(inputRoot().has('icons/src/i.svg')).toBe(true)
    })
  })

  it('are read once for every task given the same list', async () => {
    await withExecutor(async (run) => {
      await run(using())
      // Gone from this disk: a second read would leave it out.
      await rm(path.join(root, 'icons'), { recursive: true })
      await run(using({ taskId: 'pkg#other', command: 'other' }))
      expect(inputRoot().has('icons/src/i.svg')).toBe(true)
    })
  })

  it('one edited since its key was taken keeps the result out of the records', async () => {
    await writeFile(path.join(root, 'icons', 'src', 'i.svg'), 'edited\n')
    await withExecutor(async (run, warns) => {
      await run(using({ cacheKey: 'k-lib-moved' }))
      expect(warns.join()).toContain('`icons/src/i.svg` changed after its key was taken')
    })
    expect(fake.actions.has(execDigestFor('k-lib-moved').hash)).toBe(false)
  })

  it('go up again when the server says it lost them', async () => {
    const lost = sha256(bytes('icon\n'))
    let asked = 0
    fake.onExecute = () => {
      asked++
      if (asked > 1) return { response: { result: { exit_code: 0, ...wrote() } } }
      fake.blobs.delete(lost.hash)
      return { response: { status: { code: 9, message: 'missing inputs' } } }
    }
    await withExecutor((run) => run(using()))
    expect([asked, fake.blobs.has(lost.hash)]).toEqual([2, true])
  })
})

describe.if(CHUNKING_SUPPORTED)('the execution record, what a replay hands back', () => {
  it('a probe that cannot run is a miss; a replay delivers stdout but keeps no copy when capture says so', async () => {
    const out = put('probed')
    const said = put('said before')
    fake.actions.set(execDigestFor('k-probe').hash, {
      exit_code: 0,
      stdout_digest: said,
      output_files: [{ path: 'pkg/out.txt', digest: out, is_executable: false }],
    })
    await withExecutor(async (run) => {
      const before = executes()
      let printed = ''
      const res = await run(
        request({
          cacheKey: 'k-probe',
          capture: { stdout: false, stderr: true },
          onStdout: (c: string) => (printed += c),
        }),
      )
      expect([executes(), res.stdout, printed]).toEqual([before, '', 'said before'])
      fake.fail('FindMissingBlobs', 7) // PERMISSION_DENIED: not retried
      await run(request({ cacheKey: 'k-probe' }))
      expect(executes()).toBe(before + 1)
    })
  })

  it('a remote-only replay asked to defer still hands core nothing to restore', async () => {
    fake.actions.set(execDigestFor('k-only').hash, {
      exit_code: 0,
      output_files: [{ path: 'pkg/out.txt', digest: put('only'), is_executable: false }],
    })
    const res = await withExecutor((run) =>
      run(request({ cacheKey: 'k-only', remoteOnly: true, download: 'deferred' })),
    )
    expect([res.outputs, await exists('pkg/out.txt')]).toEqual([undefined, false])
  })
})

describe.if(CHUNKING_SUPPORTED)('a server refusal (F-11)', () => {
  // A raw gRPC status escaped `execute` and the scheduler printed it as
  // "internal error in pkg#gen", which reads as a vx bug.
  it('is a UserError naming the task and the status', async () => {
    const got = await withExecutor(async (run) => {
      fake.fail('Execute', grpc.status.PERMISSION_DENIED, 5)
      try {
        return await run(request()).then(
          () => 'resolved',
          (e: Error) => [isUserError(e), e.message],
        )
      } finally {
        fake.fail('Execute', grpc.status.PERMISSION_DENIED, 0)
      }
    })
    expect(got).toEqual([
      true,
      'pkg#gen: the remote server failed the call — 7 PERMISSION_DENIED: injected PERMISSION_DENIED',
    ])
  })

  // grpc-js names a code it does not know `undefined`: "42 undefined: weird".
  it('names a status code gRPC does not know by its number', async () => {
    const got = await withExecutor((run) => {
      fake.onExecute = () => ({ error: { code: 42 as grpc.status, details: 'weird' } })
      return refusal(run(request()))
    })
    expect(got).toBe('pkg#gen: the remote server failed the call — gRPC code 42: weird')
  })

  // CONTROL: a plain Error (core's own contract broken) stays one.
  it('leaves an error that is not a gRPC status as it was', async () => {
    const got = await withExecutor((run) =>
      run(request({ inputs: undefined })).then(
        () => 'resolved',
        (e: Error) => [isUserError(e), e.message],
      ),
    )
    expect(got).toEqual([false, 'pkg#gen reached the remote executor with no described inputs'])
  })
})

describe.if(CHUNKING_SUPPORTED)('where an executed task’s outputs go', () => {
  beforeEach(() => {
    const made = put('made')
    fake.onExecute = () => ({
      response: { result: { exit_code: 0, output_files: [{ path: 'out.txt', digest: D(made) }] } },
    })
  })

  it('remote-only: not onto this disk, and nothing deferred', async () => {
    await withExecutor(async (run) => {
      const only = await run(request({ remoteOnly: true }))
      const onlyDeferred = await run(request({ remoteOnly: true, download: 'deferred' }))
      expect([only.outputs, onlyDeferred.outputs, await exists('pkg/out.txt')]).toEqual([
        undefined,
        undefined,
        false,
      ])
    })
  })

  it('deferred: not yet, and the closure core gets restores them', async () => {
    await withExecutor(async (run) => {
      const res = await run(request({ download: 'deferred' }))
      expect(await exists('pkg/out.txt')).toBe(false)
      await (res.outputs as { materialize: () => Promise<void> }).materialize()
    })
    expect(await readFile(path.join(root, 'pkg', 'out.txt'), 'utf8')).toBe('made')
  })

  it('a root-anchored output runs at the input root, keeps the project dir, lands at the root', async () => {
    await mkdir(path.join(root, 'shared'), { recursive: true })
    await writeFile(path.join(root, 'shared', 'x.txt'), 'x')
    const mod = put('module')
    fake.onExecute = () => ({
      response: {
        result: { exit_code: 0, output_files: [{ path: 'node_modules/.m', digest: D(mod) }] },
      },
    })
    const base = request()
    await withExecutor((run) =>
      run(
        request({
          outputs: { files: [], workspaceFiles: ['node_modules/.m'] },
          inputs: { ...base.inputs!, files: [{ path: 'shared/x.txt', digest: 'unused' }] },
        }),
      ),
    )
    expect(lastCommand()['workingDirectory'] ?? '').toBe('')
    expect(inputRoot().get('pkg')).toBe('dir')
    expect(await readFile(path.join(root, 'node_modules', '.m'), 'utf8')).toBe('module')
  })
})

describe.if(CHUNKING_SUPPORTED)('the Action it builds, beyond the Action', () => {
  it('the Command carries the platform too, and every call names the action', async () => {
    await withExecutor((run) => run(request()), { platform: { OSFamily: 'linux' } })
    const properties = (lastCommand()['platform'] as { properties: unknown[] }).properties
    expect(properties).toEqual([{ name: 'OSFamily', value: 'linux' }])
    const call = fake.calls.filter((c) => c.method === 'Execute').at(-1)!
    const actionHash = (call.request['action_digest'] as { hash: string }).hash
    const header = call.metadata.get('build.bazel.remote.execution.v2.requestmetadata-bin')[0]
    expect(Buffer.from(header as Buffer).includes(actionHash)).toBe(true)
  })

  it('a task’s own timeout ends it before the plugin’s stall bound, as timed out', async () => {
    let release!: () => void
    fake.onExecute = () => ({
      stages: ['EXECUTING'],
      hold: new Promise<void>((r) => {
        release = r
      }),
    })
    const cancels = () => fake.calls.filter((c) => c.method === 'CancelOperation').length
    const before = cancels()
    try {
      // The worker keeps the task's clock; one that never answers is waited
      // for 5 s more.
      const res = await withExecutor((run) => run(request({ timeoutMs: 200 })), {
        executeTimeoutMs: 60_000,
      })
      expect([res.timedOut, res.exitCode, cancels() - before]).toEqual([true, 143, 1])
    } finally {
      release()
    }
  }, 15_000)

  it('a stall that fires during the re-attach backoff still bounds the task', async () => {
    // Execute and the first two WaitExecutions each drop at once, so the
    // stall (700 ms from Execute's EXECUTING) fires inside the third
    // backoff, 500 → 2100 ms; the WaitExecution after it would hold forever.
    // Heard in the backoff it lands near 700 ms; heard only when the backoff
    // ends, near 2100. The second backoff (100 → 500) left a bound of 350
    // 150 ms over the honest path, inside a loaded runner's stall (M-8).
    let release!: () => void
    const forever = new Promise<void>((r) => {
      release = r
    })
    let waits = 0
    let t0 = 0
    fake.onExecute = (_r, method) => {
      if (method === 'Execute') t0 = Date.now()
      return method === 'Execute' || waits++ < 2
        ? { stages: ['EXECUTING'], error: { code: grpc.status.UNAVAILABLE, details: 'drop' } }
        : { stages: ['EXECUTING'], hold: forever }
    }
    try {
      const refused = await withExecutor(
        (run) =>
          refusal(
            Promise.race([
              run(request()),
              Bun.sleep(3000).then(() => {
                throw new Error('the stall was lost in the backoff')
              }),
            ]),
          ),
        { executeTimeoutMs: 700 },
      )
      const elapsed = Date.now() - t0
      expect(refused).toContain('was still executing 700ms after the worker started it')
      expect([waits, elapsed < 1400]).toEqual([2, true])
    } finally {
      release()
    }
  })

  it('a server that answers EXECUTING and hangs up on every attach is ended by the stall bound', async () => {
    // Such an attach delivered an operation, so it spends no retry budget;
    // only the task's stall bound ends the loop.
    fake.onExecute = () => ({ stages: ['EXECUTING'], endEarly: true })
    const refused = await withExecutor(
      (run) =>
        refusal(
          Promise.race([
            run(request()),
            Bun.sleep(5000).then(() => {
              throw new Error('the loop outlived the stall')
            }),
          ]),
        ),
      { executeTimeoutMs: 700 },
    )
    expect(refused).toContain('was still executing 700ms after the worker started it')
  })

  it('the run stopping or its timeout cancels the operation and ends as a kill; stopped before, nothing is sent', async () => {
    // Before, the stop was unheard: vx waited on the remote as long as the
    // action ran, here forever. Then it was a refusal (exit 1, no key, never
    // timed out) that left the action running on its worker (Growth,
    // reapi-remote-timeout).
    let release!: () => void
    const forever = new Promise<void>((r) => {
      release = r
    })
    let executes = 0
    const stop = new AbortController()
    // The stop comes once the server holds the call: on a 200 ms timer, a
    // loaded box stopped the run before its Execute was sent, so nothing
    // was there to cancel (6 of 20 beside twelve busy loops, M-33). After
    // the first stage, so the client holds the operation's name to cancel.
    fake.onExecute = () => {
      executes++
      setTimeout(() => stop.abort(), 150)
      return { stages: ['EXECUTING'], hold: forever }
    }
    const cancelled = fake.executesCancelled
    const from = fake.calls.length
    const ended = (r: { exitCode: number; signal?: string | number }) => [r.exitCode, r.signal]
    try {
      const stopped = await withExecutor(async (run) =>
        ended(
          await Promise.race([
            run(request({ signal: stop.signal })),
            Bun.sleep(5000).then(() => {
              throw new Error('the stop was not heard')
            }),
          ]),
        ),
      )
      // The cancel reaches the server on its own time: polled as the sibling
      // rows do, not a fixed 50 ms.
      const deadline = Date.now() + 3_000
      while (fake.executesCancelled === cancelled && Date.now() < deadline) await Bun.sleep(5)
      const ops = fake.calls
        .slice(from)
        .filter((c) => c.method === 'CancelOperation')
        .map((c) => c.request['name'])
      const before = await withExecutor(async (run) =>
        ended(await run(request({ signal: stop.signal }))),
      )
      expect([stopped, fake.executesCancelled - cancelled, ops.length, before, executes]).toEqual([
        [143, 'SIGTERM'],
        1,
        1,
        [143, 'SIGTERM'],
        1,
      ])
    } finally {
      release()
    }
  })

  it('an operation that ends in an error refuses with its message', async () => {
    fake.onExecute = () => ({ opError: { code: 9, message: 'precondition' } })
    expect(await withExecutor((run) => refusal(run(request())))).toContain(
      'execution failed for pkg#gen: precondition',
    )
  })
})

describe.if(CHUNKING_SUPPORTED)('the record a success writes', () => {
  it('a failure writes none', async () => {
    fake.onExecute = () => ({ response: { result: { exit_code: 3 } } })
    await withExecutor((run) => run(request({ cacheKey: 'k-failed' })))
    expect(fake.actions.has(execDigestFor('k-failed').hash)).toBe(false)
  })

  it('the executable bit and symlinks are recorded, rebased; a failed write warns', async () => {
    const tool = put('#!/bin/sh')
    fake.onExecute = () => ({
      response: {
        result: {
          exit_code: 0,
          output_files: [{ path: 'bin/tool', digest: D(tool), is_executable: true }],
          output_symlinks: [{ path: 'bin/alias', target: 'tool' }],
        },
      },
    })
    await withExecutor(async (run, warns) => {
      const outputs = { files: ['bin/*'], workspaceFiles: [] }
      await run(request({ cacheKey: 'k-bits', outputs }))
      fake.fail('UpdateActionResult', grpc.status.PERMISSION_DENIED)
      await run(request({ cacheKey: 'k-unwritten', outputs }))
      expect(
        warns.filter((w) => w.startsWith('[vx] vx-reapi: could not record execution')),
      ).toEqual([
        '[vx] vx-reapi: could not record execution for pkg#gen: 7 PERMISSION_DENIED: injected PERMISSION_DENIED',
      ])
    })
    const record = fake.actions.get(execDigestFor('k-bits').hash) as {
      output_files: { path: string; is_executable: boolean }[]
      output_symlinks: { path: string; target: string }[]
    }
    expect(record.output_files).toMatchObject([{ path: 'pkg/bin/tool', is_executable: true }])
    expect(record.output_symlinks).toMatchObject([{ path: 'pkg/bin/alias', target: 'tool' }])
  })

  it('a project glob with a wildcard mid-path is recorded one entry per match', async () => {
    const gen = (file: string): Directory => ({
      files: [{ name: file, digest: put(file), is_executable: false }],
      directories: [],
      symlinks: [],
    })
    const via = (dir: Directory): Directory => ({
      files: [{ name: 'src.ts', digest: put('src'), is_executable: false }],
      directories: [{ name: 'gen', digest: sha256(encodeDirectory(dir)) }],
      symlinks: [],
    })
    const [ga, gb] = [gen('ga'), gen('gb')]
    const [a, b] = [via(ga), via(gb)]
    const treeRoot: Directory = {
      files: [],
      directories: [
        { name: 'a', digest: sha256(encodeDirectory(a)) },
        { name: 'b', digest: sha256(encodeDirectory(b)) },
      ],
      symlinks: [],
    }
    const tree = fake.put(encodeTree(treeRoot, [a, b, ga, gb]))
    fake.onExecute = () => ({
      response: {
        result: { exit_code: 0, output_directories: [{ path: 'mods', tree_digest: D(tree) }] },
      },
    })
    await withExecutor((run) =>
      run(
        request({ cacheKey: 'k-mods', outputs: { files: ['mods/*/gen/**'], workspaceFiles: [] } }),
      ),
    )
    const record = fake.actions.get(execDigestFor('k-mods').hash) as {
      output_directories: { path: string }[]
    }
    expect(record.output_directories.map((d) => d.path)).toEqual([
      'pkg/mods/a/gen',
      'pkg/mods/b/gen',
    ])
  })

  // A first-segment wildcard at the workspace root captures `''`, and its
  // matches were recorded as `/a/gen`: a consumer grafted them under a
  // directory with an empty name, and the replay refused them as absolute.
  it('a root glob whose first segment is the wildcard records root-relative paths', async () => {
    const gen = (file: string): Directory => ({
      files: [{ name: file, digest: put(file), is_executable: false }],
      directories: [],
      symlinks: [],
    })
    const via = (dir: Directory): Directory => ({
      files: ['f', 'src.ts'].map((name) => ({ name, digest: put(name), is_executable: false })),
      directories: [{ name: 'gen', digest: sha256(encodeDirectory(dir)) }],
      symlinks: [],
    })
    const [ga, gb] = [gen('ga'), gen('gb')]
    const [a, b] = [via(ga), via(gb)]
    const treeRoot: Directory = {
      files: [],
      directories: [
        { name: 'a', digest: sha256(encodeDirectory(a)) },
        { name: 'b', digest: sha256(encodeDirectory(b)) },
      ],
      symlinks: [],
    }
    const tree = fake.put(encodeTree(treeRoot, [a, b, ga, gb]))
    fake.onExecute = () => ({
      response: {
        result: { exit_code: 0, output_directories: [{ path: '', tree_digest: D(tree) }] },
      },
    })
    await withExecutor((run) =>
      run(
        request({
          cacheKey: 'k-root-split',
          cwd: root,
          outputs: { files: ['*/gen/**', '*/f'], workspaceFiles: [] },
        }),
      ),
    )
    const record = fake.actions.get(execDigestFor('k-root-split').hash) as {
      output_directories: { path: string }[]
      output_files: { path: string }[]
    }
    expect([
      record.output_directories.map((d) => d.path),
      record.output_files.map((f) => f.path),
    ]).toEqual([
      ['a/gen', 'b/gen'],
      ['a/f', 'b/f'],
    ])
  })
})

describe.if(CHUNKING_SUPPORTED)('an output tree restores in few round trips', () => {
  it('one BatchReadBlobs for the small files of every directory', async () => {
    // Was one call per directory: a 40-directory tree, 40 sequential calls.
    const dirs: Directory[] = Array.from({ length: 40 }, (_, i) => ({
      files: [{ name: 'f.txt', digest: put(`file ${i}`), is_executable: false }],
      directories: [],
      symlinks: [],
    }))
    const treeRoot: Directory = {
      files: [],
      directories: dirs.map((d, i) => ({ name: `d${i}`, digest: sha256(encodeDirectory(d)) })),
      symlinks: [],
    }
    const tree = fake.put(encodeTree(treeRoot, dirs))
    fake.onExecute = () => ({
      response: {
        result: { exit_code: 0, output_directories: [{ path: 'out', tree_digest: D(tree) }] },
      },
    })
    const before = fake.calls.length
    await withExecutor((run) => run(request({ outputs: { files: ['out'], workspaceFiles: [] } })))
    const reads = fake.calls.slice(before).filter((c) => c.method === 'BatchReadBlobs').length
    const restored = await Promise.all(
      [0, 17, 39].map((i) => readFile(path.join(root, 'pkg', 'out', `d${i}`, 'f.txt'), 'utf8')),
    )
    expect([reads, restored]).toEqual([1, ['file 0', 'file 17', 'file 39']])
  })
})

describe.if(CHUNKING_SUPPORTED)('upstream outputs, the edges', () => {
  const upstream = (hash: string, outputs: string[] = []) => ({
    taskId: 'lib#build',
    hash,
    outputs,
  })
  const withUpstream = (...ups: ReturnType<typeof upstream>[]) => {
    const base = request()
    return request({ inputs: { ...base.inputs!, upstream: ups } })
  }
  const emptyTree = () => fake.put(new Uint8Array())
  const oneLinkTree = () =>
    fake.put(encodeTree({ files: [], directories: [], symlinks: [{ name: 'l', target: 't' }] }, []))

  it('a record graft keeps the executable bit', async () => {
    fake.actions.set(execDigestFor('up-x').hash, {
      exit_code: 0,
      output_files: [{ path: 'lib/dist/a.js', digest: put('x'), is_executable: true }],
    })
    await withExecutor((run) => run(withUpstream(upstream('up-x', ['lib/dist/a.js']))))
    expect(inputRoot().get('lib/dist/a.js')).toMatchObject({ is_executable: true })
  })

  // Item 920: the graft took a record's files and directories, not its
  // symlinks, so a consumer of a remote-only upstream ran without them.
  it('a record graft keeps the upstream’s symlinks', async () => {
    fake.actions.set(execDigestFor('up-link').hash, {
      exit_code: 0,
      output_files: [{ path: 'lib/dist/a.js', digest: put('x'), is_executable: false }],
      output_symlinks: [{ path: 'lib/dist/index.js', target: 'a.js' }],
    })
    await withExecutor((run) =>
      run(withUpstream(upstream('up-link', ['lib/dist/a.js', 'lib/dist/index.js']))),
    )
    expect(inputRoot().get('lib/dist/index.js')).toEqual({ target: 'a.js' })
  })

  it('an upstream with no record, or a record whose Tree is empty, adds nothing and runs', async () => {
    fake.actions.set(execDigestFor('up-empty').hash, {
      exit_code: 0,
      output_directories: [{ path: 'lib/dist', tree_digest: emptyTree() }],
    })
    const res = await withExecutor((run) =>
      run(withUpstream(upstream('up-none'), upstream('up-empty'))),
    )
    expect([res.exitCode, inputRoot().has('lib')]).toEqual([0, false])
  })

  it('a Tree evicted between the probe and the read refuses', async () => {
    const tree = oneLinkTree()
    fake.actions.set(execDigestFor('up-race').hash, {
      exit_code: 0,
      output_directories: [{ path: 'lib/dist', tree_digest: tree }],
    })
    fake.fail('Read', 5) // NOT_FOUND
    expect(await withExecutor((run) => refusal(run(withUpstream(upstream('up-race')))))).toBe(
      `upstream lib#build tree ${tree.hash.slice(0, 12)} evicted from CAS — re-run it (e.g. --force)`,
    )
  })

  it('a grafted Tree holding an input with other bytes says so', async () => {
    const other: Directory = {
      files: [{ name: 'in.txt', digest: put('other'), is_executable: false }],
      directories: [],
      symlinks: [],
    }
    fake.actions.set(execDigestFor('up-over').hash, {
      exit_code: 0,
      output_directories: [{ path: 'pkg/src', tree_digest: fake.put(encodeTree(other, [])) }],
    })
    const warns = await withExecutor(async (run, w) => {
      await run(withUpstream(upstream('up-over')))
      return w
    })
    expect(warns).toEqual([
      '[vx] vx-reapi: pkg#gen: `pkg/src/in.txt`, an input, has other bytes in the outputs of a task it depends on — the worker reads those',
    ])
  })
})
