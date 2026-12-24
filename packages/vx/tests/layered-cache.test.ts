// LayeredCache over the RemoteCacheLayer seam — a plain in-memory stub
// layer (core ships no wire client; the wire is a plugin concern, see
// docs/modules/cache.md#srccachelayered-cachets--the-local-cache-with-the-declared-remotes-behind-it). The stub throws like a real client would;
// LayeredCache owns dedup, provenance, and never-fail degradation.

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { Cache } from '../src/cache/cache.js'
import { LayeredCache, type RemoteCacheLayer } from '../src/cache/layered-cache.js'
import { afterRunTime, markStopped } from '../src/util/index.js'
import { indexDb, networkConcurrency } from '../src/cache/index.js'
import { runHistory, type InvocationRecord } from '../src/history/index.js'
import { isInline, removeStoredArtifact, storedArtifact } from './helpers/stored-artifact.js'
import { layeredOver } from './helpers/layered.js'
import { TAR_STORE } from './helpers/tar-store.js'
// ui draws the notices the modules under test say (util/notice.ts), as in vx.
import '../src/ui/index.js'

/** A minimal invocation row: `recordRunBundle` is the only run-history write a layer takes. */
function invocation(runId: string): InvocationRecord {
  return {
    runId,
    command: 'vx run build',
    requestedTasks: JSON.stringify(['build']),
    cachePolicy: 'local:rw,remote:',
    concurrency: 1,
    flow: 'broad',
    startedAt: Date.now() - 10,
    endedAt: Date.now(),
    totalDurationMs: 10,
    taskCount: 1,
    failedCount: 0,
    hitCount: 0,
    hitLocalCount: 0,
    hitRemoteCount: 0,
    upToDateCount: 0,
    restoredLocalCount: 0,
    restoredRemoteCount: 0,
    exitOk: true,
    commitSha: null,
    branch: null,
    dirty: null,
    ci: false,
    ciProvider: null,
    host: null,
    os: null,
    arch: null,
    vxVersion: '0.0.0',
  }
}

interface StubRemote {
  layer: RemoteCacheLayer
  store: Map<string, Uint8Array>
  /** What `get` wraps the stored bytes in — the contract takes either. */
  bodyKind: 'blob' | 'response'
  /** Every body `put` received, as handed over. */
  putBodies: Blob[]
  gets: number
  puts: number
  heads: number
  hasManyCalls: number
  /** Per-call latency for get() — lets a test hold pulls open. */
  getLatencyMs: number
  /** When true every call throws (a fully-broken remote). */
  failAll: boolean
  /** Gate for put(): when set, every put awaits it before completing. */
  putGate?: Promise<void>
  putStarted: boolean
  putFinished: boolean
}

function stubRemote(): StubRemote {
  const state: StubRemote = {
    store: new Map<string, Uint8Array>(),
    bodyKind: 'blob',
    putBodies: [],
    gets: 0,
    puts: 0,
    heads: 0,
    hasManyCalls: 0,
    getLatencyMs: 0,
    failAll: false,
    putStarted: false,
    putFinished: false,
    layer: {
      async has(hash) {
        state.heads++
        if (state.failAll) throw new Error('remote down')
        return state.store.has(hash) ? {} : null
      },
      async hasMany(hashes) {
        state.hasManyCalls++
        if (state.failAll) throw new Error('remote down')
        return new Map(hashes.filter((h) => state.store.has(h)).map((h) => [h, {}]))
      },
      async get(hash) {
        state.gets++
        if (state.failAll) throw new Error('remote down')
        if (state.getLatencyMs > 0) await Bun.sleep(state.getLatencyMs)
        const body = state.store.get(hash)
        if (!body) return null
        const copy = body.slice()
        return {
          body: state.bodyKind === 'blob' ? new Blob([copy]) : new Response(copy),
          durationMs: 42,
        }
      },
      async put(hash, body) {
        state.puts++
        state.putStarted = true
        state.putBodies.push(body)
        if (state.failAll) throw new Error('remote down')
        if (state.putGate !== undefined) await state.putGate
        state.store.set(hash, await body.bytes())
        state.putFinished = true
      },
    },
  }
  return state
}

describe('LayeredCache', () => {
  let workspaceRoot: string
  let projectDir: string
  let cacheDir: string
  let local: Cache
  let remote: StubRemote

  beforeEach(async () => {
    workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'vx-layered-'))
    projectDir = path.join(workspaceRoot, 'project')
    cacheDir = path.join(workspaceRoot, '.vx', 'cache')
    await mkdir(projectDir, { recursive: true })
    local = new Cache(cacheDir, undefined, undefined, undefined, undefined, undefined, TAR_STORE)
    remote = stubRemote()
  })

  afterEach(async () => {
    local.close()
    await rm(workspaceRoot, { recursive: true, force: true })
  })

  function makeLayered(opts?: {
    onRemoteError?: (e: Error) => void
    uploadConcurrency?: number
  }): LayeredCache {
    return layeredOver(local, remote.layer, {
      ...(opts?.uploadConcurrency !== undefined
        ? { uploadConcurrency: opts.uploadConcurrency }
        : {}),
      onRemoteError:
        opts?.onRemoteError ??
        (() => {
          /* suppress; tests assert via counters when relevant */
        }),
    })
  }

  /** Wipe + reopen the local cache so the stub remote is the only source. */
  async function wipeLocal(): Promise<void> {
    local.close()
    await rm(cacheDir, { recursive: true, force: true })
    local = new Cache(cacheDir, undefined, undefined, undefined, undefined, undefined, TAR_STORE)
  }

  /** `file`: incompressible bytes past INLINE_MAX beside it, so the artifact is a file. */
  async function saveSample(
    cache: Cache | LayeredCache,
    hash: string,
    file = false,
  ): Promise<void> {
    const outFile = path.join(projectDir, 'dist', 'out.txt')
    await mkdir(path.dirname(outFile), { recursive: true })
    await writeFile(
      outFile,
      file
        ? Buffer.concat([
            Buffer.from(`produced-${hash}`),
            crypto.getRandomValues(new Uint8Array(48 * 1024)),
          ])
        : `produced-${hash}`,
    )
    await cache.save({
      hash,
      projectDir,
      outputFiles: [outFile],
      entry: {
        taskId: 'pkg#build',
        command: 'echo produced',
        durationMs: 5,
        stdout: 'compiling…',
      },
    })
    // save() queues the remote PUT in the background (run() drains at
    // end-of-run); tests asserting on the remote side drain here.
    if (cache instanceof LayeredCache) await cache.drainUploads()
  }

  it('save() writes local AND uploads to remote', async () => {
    const layered = makeLayered()
    await saveSample(layered, 'h-save')

    // Local entry present.
    const got = await local.get('h-save')
    expect(got).not.toBeNull()

    // Remote received the artifact bytes for the same hash.
    expect(remote.puts).toBe(1)
    expect(remote.store.get('h-save')!.byteLength).toBeGreaterThan(0)
  })

  // A DTE worker HEADed each upload of a key the run had found in no cache
  // (turboCache()), and a write-only lane asked `has` too (2026-10-25).
  for (const read of [true, false])
    it(`save({ absent }) tells the remote the key is missing and asks no has (read ${read})`, async () => {
      const told: string[] = []
      const layered = layeredOver(
        local,
        {
          ...remote.layer,
          missing(hash) {
            told.push(hash)
          },
        },
        { policy: { localRead: true, localWrite: true, remoteRead: read, remoteWrite: true } },
      )
      const outFile = path.join(projectDir, 'dist', 'absent.txt')
      await mkdir(path.dirname(outFile), { recursive: true })
      await writeFile(outFile, 'x')
      const entry = { taskId: 'pkg#build', command: 'c', durationMs: 1, stdout: '' }
      await layered.save({
        hash: 'h-absent',
        projectDir,
        outputFiles: [outFile],
        entry,
        absent: true,
      })
      await layered.drainUploads()
      expect(remote.heads).toBe(0)
      await layered.save({ hash: 'h-asked', projectDir, outputFiles: [outFile], entry })
      await layered.drainUploads()
      expect(remote.heads).toBe(read ? 0 : 1)
      expect(told).toEqual(['h-absent'])
      expect(remote.puts).toBe(2)
    })

  it('save() does not fail when the remote rejects', async () => {
    remote.failAll = true
    const layered = makeLayered()
    // Should resolve normally — remote error is logged, not thrown.
    await expect(saveSample(layered, 'h-rem-err')).resolves.toBeUndefined()
    expect(await local.get('h-rem-err')).not.toBeNull()
  })

  // A distributed run's worker told the orchestrator its task was saved
  // though no remote took the upload, and the run failed restoring it
  // (2026-10-25): the worker now asks.
  it('uploaded() says whether a remote took what save() sent', async () => {
    const layered = makeLayered()
    expect(await layered.uploaded('h-up')).toBeUndefined()
    await saveSample(layered, 'h-up')
    expect(await layered.uploaded('h-up')).toBe(true)
    remote.failAll = true
    await saveSample(layered, 'h-refused')
    expect(await layered.uploaded('h-refused')).toBe(false)
  })

  // A CI job whose token the server refused said "remote 1↑" though its
  // remote was off and sent nothing (found 2026-10-25 on a fresh repo).
  it('counts no upload a remote put declined with false', async () => {
    const layered = makeLayered()
    const put = remote.layer.put.bind(remote.layer)
    remote.layer.put = async () => false
    await saveSample(layered, 'h-declined')
    await layered.drainUploads()
    expect(local.uploads).toMatchObject({ count: 0, bytes: 0, failed: 0 })
    expect(await layered.uploaded('h-declined')).toBe(false)
    remote.layer.put = put
    await saveSample(layered, 'h-sent')
    await layered.drainUploads()
    expect(local.uploads.count).toBe(1)
  })

  it('get() returns local entry without touching remote when local has it', async () => {
    await saveSample(local, 'h-local')

    const layered = makeLayered()
    const hit = await layered.get('h-local')
    expect(hit).not.toBeNull()
    expect(hit?.source).toBe('local')
    expect(remote.gets).toBe(0)
  })

  it('get() falls back to remote and materializes into local', async () => {
    // Seed the remote: a save through a LayeredCache uploads a real packed
    // artifact for the hash, then wipe local.
    await saveSample(makeLayered(), 'h-remote-only')
    expect(remote.store.has('h-remote-only')).toBe(true)
    await wipeLocal()
    const layered = makeLayered()

    // Local is empty.
    expect(await local.get('h-remote-only')).toBeNull()

    // get() pulls from remote, materializes locally. Caller passes
    // taskId/command via ctx so the materialized SQL row carries
    // queryable metadata (the artifact bytes don't).
    const hit = await layered.get('h-remote-only', {
      taskId: 'pkg#build',
      command: 'echo produced',
    })
    expect(hit).not.toBeNull()
    expect(hit?.source).toBe('remote')
    expect(hit?.command).toBe('echo produced')
    expect(hit?.exitCode).toBe(0)
    expect(hit?.stdout).toBe('compiling…')
    expect(hit?.outputFiles).toEqual(['dist/out.txt'])
    // The remote-reported duration rode the ingest.
    expect(hit?.durationMs).toBe(42)

    // Local is now populated for next time, and a follow-up lookup
    // reports source='local' (the remote pull only fires once).
    const next = await local.get('h-remote-only')
    expect(next).not.toBeNull()
    expect(next?.source).toBe('local')
  })

  it('get() after a pull whose remote gave no task time waits for the next one too', async () => {
    await saveSample(makeLayered(), 'h-untimed')
    await wipeLocal()
    const { get } = remote.layer
    // A body the pace check sees half of: 60 ms are left at 60 ms in.
    remote.layer.get = async (hash) => {
      const got = await get(hash)
      if (!got) return null
      const bytes = await got.body.bytes()
      const half = bytes.length >> 1
      const stream = new ReadableStream<Uint8Array>({
        async start(c) {
          c.enqueue(bytes.subarray(0, half))
          await Bun.sleep(120)
          c.enqueue(bytes.subarray(half))
          c.close()
        },
      })
      return { body: new Response(stream), durationMs: undefined }
    }
    for (const pull of ['first', 'second']) {
      await local.discard('h-untimed')
      const layered = makeLayered()
      layered.remoteKnown(['h-untimed'])
      const hit = await layered.get('h-untimed', { taskId: 'pkg#build', command: 'x' })
      expect([pull, hit?.source]).toEqual([pull, 'remote'])
    }
  })

  it('get() degrades a corrupt remote artifact to a miss instead of throwing', async () => {
    // The remote "has" the hash, but the body is not a zstd artifact —
    // a truncated/garbage upload from another writer. The layered cache
    // must report it via onRemoteError and return null so the run falls
    // back to executing the task.
    remote.store.set('h-corrupt', new TextEncoder().encode('definitely not zstd'))
    const errors: Error[] = []
    const layered = makeLayered({ onRemoteError: (e) => errors.push(e) })

    const hit = await layered.get('h-corrupt', { taskId: 'pkg#build', command: 'tsc' })
    expect(hit).toBeNull()
    expect(errors).toHaveLength(1)

    // Nothing half-ingested locally, and a later save of the same hash
    // (the task re-executed) still works.
    expect(await local.get('h-corrupt')).toBeNull()
    await saveSample(layered, 'h-corrupt')
    expect(await local.get('h-corrupt')).not.toBeNull()
    // And the re-run's save replaces the bad bytes there: held as fetched,
    // the key was never sent again and every machine rebuilt it (2026-10-24).
    expect(remote.puts).toBe(1)
  })

  // A layer that checks bytes as they pass (vx-reapi's digest) refuses them
  // at the body's end, and a plugin may load its own copy of core: such a
  // refusal named CorruptArtifactError is bad bytes there, as core's own
  // is, while any other body error (a dropped socket) leaves the key held.
  it('a body refused as a CorruptArtifactError by a layer is sent over again', async () => {
    const bodyFails = (err: Error) => async () => ({
      body: new Response(
        new ReadableStream<Uint8Array>({
          start: (c) => c.enqueue(new Uint8Array([1, 2, 3])),
          pull: (c) => c.error(err),
        }),
      ),
      durationMs: undefined,
    })
    class ForeignCorrupt extends Error {
      override name = 'CorruptArtifactError'
    }
    const metas: object[] = []
    const put = remote.layer.put.bind(remote.layer)
    remote.layer.put = (hash, body, meta) => (metas.push(meta), put(hash, body, meta))
    const puts = async (err: Error, hash: string): Promise<object[]> => {
      remote.layer.get = bodyFails(err)
      const layered = makeLayered()
      expect(await layered.get(hash)).toBeNull()
      await saveSample(layered, hash)
      await layered.drainUploads()
      return metas.splice(0)
    }
    // `replace` tells a wire that keeps a held key's bytes to send these over them.
    expect([
      await puts(new ForeignCorrupt('digest mismatch'), 'h-refused'),
      await puts(new Error('socket reset'), 'h-reset'),
    ]).toEqual([[{ durationMs: 5, taskId: 'pkg#build', replace: true }], []])
  })

  // A body past this machine's artifact ceiling is no corruption: a machine
  // with a higher ceiling reads the remote's copy whole. Said "corrupt", it
  // was distrusted and the re-run's save sent over it (2026-11-23).
  it("a body past this machine's ceiling is a miss said so, the remote's copy kept", async () => {
    const metas: object[] = []
    const put = remote.layer.put.bind(remote.layer)
    remote.layer.put = (hash, body, meta) => (metas.push(meta), put(hash, body, meta))
    remote.layer.get = async () => ({
      body: new Response('x', { headers: { 'content-length': String(2 ** 31) } }),
      durationMs: undefined,
    })
    const errors: Error[] = []
    const layered = makeLayered({ onRemoteError: (e) => errors.push(e) })
    expect(await layered.get('h-past')).toBeNull()
    await saveSample(layered, 'h-past')
    await layered.drainUploads()
    expect(metas).toEqual([])
    expect(errors.map((e) => e.message.includes('cache.artifactCeiling: a miss'))).toEqual([true])
  })

  // A plugin's shape is a boundary (item 252): the line names the call
  // and the shape, never "corrupt artifact" for a body that is a string.
  it('get() that resolves the wrong shape is named as the plugin bug and degraded to a miss', async () => {
    const errors: Error[] = []
    const shaped = {
      has: async () => ({}),
      get: async () => ({ body: 'abc', durationMs: 1 }),
      put: async () => {},
    } as unknown as RemoteCacheLayer
    const layered = layeredOver(local, shaped, { onRemoteError: (e) => errors.push(e) })
    expect(await layered.get('h-shape', { taskId: 'pkg#build', command: 'tsc' })).toBeNull()
    expect(errors.map((e) => e.message)).toEqual([
      'download h-shape failed: remote cache layer returned an invalid result: get() resolved body is string (expected { body: Blob | Response, durationMs } or null) — a plugin bug, degraded to a miss',
    ])
    expect(await local.get('h-shape')).toBeNull()
  })

  // A remote never breaks a run, and a guard never turns an honest slow
  // download into a miss: `run.pluginTimeout` bounds the wait for the
  // answer, then the wait between bytes, never the whole download.
  describe('a remote that stops answering is a miss; a slow one that streams is not', () => {
    const withTimeout = async <T>(ms: string, work: () => Promise<T>): Promise<T> => {
      const prev = process.env['VX_RUN_PLUGIN_TIMEOUT']
      process.env['VX_RUN_PLUGIN_TIMEOUT'] = ms
      try {
        return await work()
      } finally {
        if (prev === undefined) delete process.env['VX_RUN_PLUGIN_TIMEOUT']
        else process.env['VX_RUN_PLUGIN_TIMEOUT'] = prev
      }
    }
    /** A layer answering `whole` after `answerMs` as a Response sending a chunk per `everyMs`, then `stall`ing if asked. */
    const trickling = (
      whole: Uint8Array,
      everyMs: number,
      stall = false,
      answerMs = 0,
    ): RemoteCacheLayer => ({
      has: async () => ({}),
      get: async () => {
        await Bun.sleep(answerMs)
        const chunks = Array.from({ length: 8 }, (_, i) =>
          whole.slice((i * whole.length) / 8, ((i + 1) * whole.length) / 8),
        )
        let i = 0
        return {
          body: new Response(
            new ReadableStream<Uint8Array>({
              async pull(c) {
                if (stall && i === 4) return new Promise(() => {})
                await Bun.sleep(everyMs)
                if (i < chunks.length) c.enqueue(chunks[i++]!)
                else c.close()
              },
            }),
          ),
          durationMs: 42,
        }
      },
      put: async () => {},
    })

    it('a get that never answers', async () => {
      const errors: Error[] = []
      const hung = {
        has: async () => ({}),
        get: () => new Promise(() => {}),
        put: async () => {},
      } as unknown as RemoteCacheLayer
      const layered = layeredOver(local, hung, { onRemoteError: (e) => errors.push(e) })
      expect(
        await withTimeout('50ms', () =>
          layered.get('h-hung', { taskId: 'pkg#build', command: 'tsc' }),
        ),
      ).toBeNull()
      expect(errors.map((e) => e.message)).toEqual([
        'download h-hung failed: get() did not answer within 50 ms (run.pluginTimeout) — degraded to a miss',
      ])
    })

    // A few at a time, each download waited out the limit of its own.
    it.each([
      ['no answer', () => new Promise(() => {})],
      ['an answer without an end', async () => ({ body: new Response(new ReadableStream()) })],
    ])('two downloads in a row with %s: the server is waited for no more', async (_, answer) => {
      let asked = 0
      const hung = {
        has: async () => ({}),
        get: () => (asked++, answer()),
        put: async () => {},
      } as unknown as RemoteCacheLayer
      const layered = layeredOver(local, hung, { onRemoteError: () => {} })
      layered.downloadsAtOnce = 1
      const all = (): Promise<unknown[]> =>
        Promise.all(Array.from({ length: 10 }, (_, i) => layered.prefetch(`h-${i}`)))
      expect(await withTimeout('50ms', all)).toEqual(Array(10).fill(false))
      expect(asked).toBe(2)
    })

    it('a server that breaks bodies off answers still, and one key asked again counts once', async () => {
      let asked = 0
      const broken = {
        has: async () => ({}),
        get: async () => (
          asked++,
          {
            body: new Response(
              new ReadableStream({ pull: (c) => c.error(new Error('connection reset')) }),
            ),
          }
        ),
        put: async () => {},
      } as unknown as RemoteCacheLayer
      const resets = layeredOver(local, broken, { onRemoteError: () => {} })
      resets.downloadsAtOnce = 1
      await Promise.all(Array.from({ length: 6 }, (_, i) => resets.prefetch(`h-${i}`)))
      expect(asked).toBe(6)

      let others = 0
      const oneStalls = {
        has: async () => ({}),
        get: (h: string) => (h === 'h-bad' ? new Promise(() => {}) : (others++, null)),
        put: async () => {},
      } as unknown as RemoteCacheLayer
      const layered = layeredOver(local, oneStalls, { onRemoteError: () => {} })
      layered.downloadsAtOnce = 1
      await withTimeout('50ms', () => layered.getSaved('h-bad'))
      await layered.prefetch('h-good')
      expect(others).toBe(1)
    })

    // All under way went silent together, and the rest of the run was built again.
    it('one pause of a server costs the downloads under way, not the rest', async () => {
      let asked = 0
      const pauses = {
        has: async () => ({}),
        get: () => (++asked > 4 ? Promise.resolve(null) : new Promise(() => {})),
        put: async () => {},
      } as unknown as RemoteCacheLayer
      const layered = layeredOver(local, pauses, { onRemoteError: () => {} })
      layered.downloadsAtOnce = 4
      await withTimeout('50ms', () =>
        Promise.all(Array.from({ length: 20 }, (_, i) => layered.prefetch(`h-${i}`))),
      )
      expect(asked).toBe(20)
    })

    // The run waits for the batch's answer before it ends.
    it('a hasMany or a has that never answers', async () => {
      const errors: Error[] = []
      const hung = {
        has: () => new Promise(() => {}),
        hasMany: () => new Promise(() => {}),
        get: async () => null,
        put: async () => {},
      } as unknown as RemoteCacheLayer
      const layered = layeredOver(local, hung, { onRemoteError: (e) => errors.push(e) })
      const both = (): Promise<unknown[]> =>
        Promise.all([layered.remoteHasMany(['h-many']), layered.has('h-one')])
      expect(await withTimeout('50ms', both)).toEqual([null, null])
      expect(errors.map((e) => e.message).sort()).toEqual([
        'probe h-one failed: has() did not answer within 50 ms (run.pluginTimeout) — degraded to a miss',
        'probe of 1 artifact failed: hasMany() did not answer within 50 ms (run.pluginTimeout) — degraded to a miss',
      ])
    })

    // 300 changed tasks waited their 3 s in turn, a few at a time: a minute.
    it('a server no connection reaches is waited for once, until it is reached', async () => {
      let asked = 0
      const away = {
        answerMs: undefined as number | undefined,
        has: async () => ({}),
        get: () => (asked++, new Promise<null>(() => {})),
        put: async () => {},
      }
      const errors: Error[] = []
      const layered = layeredOver(local, away, { onRemoteError: (e) => errors.push(e) })
      const get = (hash: string) =>
        withTimeout('50ms', () => layered.get(hash, { taskId: 'pkg#build', command: 'tsc' }))
      for (let i = 0; i < 5; i++) expect(await get(`h-${i}`)).toBeNull()
      expect(asked).toBe(1)
      expect(errors.length).toBe(1)
      away.answerMs = 60
      expect(await get('h-reached')).toBeNull()
      expect(asked).toBe(2)
    })

    // Ctrl-Z and `fg` in the middle of a pull built every task again.
    it('the time vx is stopped is no silence of the remote', async () => {
      await saveSample(makeLayered(), 'h-stopped')
      const whole = remote.store.get('h-stopped')!
      await wipeLocal()
      // The answer counts from when it is asked: late, on a busy disk, its end falls after the pause.
      const layered = layeredOver(local, trickling(whole, 0, false, 1_500))
      const went = Promise.withResolvers<void>()
      markStopped(true)
      try {
        const got = withTimeout('1s', () =>
          layered.get('h-stopped', { taskId: 'pkg#build', command: 'echo produced' }),
        )
        afterRunTime(0, went.resolve)
        await Bun.sleep(2_000)
        markStopped(false)
        expect((await got) !== null).toBe(true)
        await went.promise
      } finally {
        markStopped(false)
      }
    })

    // A server that starts on its first request answered after 4 s: every hit
    // asked meanwhile was given up at 3 s, though the layer had 30 s.
    it('a get within the time its layer names is no miss, one past it is', async () => {
      await saveSample(makeLayered(), 'h-sleeps')
      const whole = remote.store.get('h-sleeps')!
      for (const [answerMs, hit] of [
        [2_000, true],
        [60, false],
      ] as const) {
        await wipeLocal()
        const errors: Error[] = []
        const slow = Object.assign(trickling(whole, 0, false, 200), { answerMs })
        const layered = layeredOver(local, slow, { onRemoteError: (e) => errors.push(e) })
        const got = await withTimeout('50ms', () =>
          layered.get('h-sleeps', { taskId: 'pkg#build', command: 'echo produced' }),
        )
        expect([got !== null, errors.map((e) => e.message)]).toEqual([
          hit,
          hit
            ? []
            : ['download h-sleeps failed: get() did not answer within 60 ms — degraded to a miss'],
        ])
      }
    })

    it('a body that stops sending bytes, leaving nothing behind', async () => {
      await saveSample(makeLayered(), 'h-stall')
      const whole = remote.store.get('h-stall')!
      await wipeLocal()
      const errors: Error[] = []
      const layered = layeredOver(local, trickling(whole, 5, true), {
        onRemoteError: (e) => errors.push(e),
      })
      expect(
        await withTimeout('80ms', () =>
          layered.get('h-stall', { taskId: 'pkg#build', command: 'echo produced' }),
        ),
      ).toBeNull()
      expect(errors.map((e) => e.message)).toEqual([
        'download h-stall failed: no bytes for 80 ms (run.pluginTimeout) — degraded to a miss',
      ])
      expect(await local.has('h-stall')).toBeNull()
    })

    it('a download longer than the timeout that keeps streaming is a hit', async () => {
      await saveSample(makeLayered(), 'h-slow')
      const whole = remote.store.get('h-slow')!
      await wipeLocal()
      const errors: Error[] = []
      // 8 chunks 40 ms apart: ~320 ms in all, past a 100 ms bound.
      const layered = layeredOver(local, trickling(whole, 40), {
        onRemoteError: (e) => errors.push(e),
      })
      const hit = await withTimeout('100ms', () =>
        layered.get('h-slow', { taskId: 'pkg#build', command: 'echo produced' }),
      )
      expect([errors, hit?.source]).toEqual([[], 'remote'])
    })

    it("'0ms' guards nothing: never a miss of its own", async () => {
      await saveSample(makeLayered(), 'h-zero')
      const whole = remote.store.get('h-zero')!
      await wipeLocal()
      const errors: Error[] = []
      // Answered 30 ms in: a zero bound would have missed it.
      const layered = layeredOver(local, trickling(whole, 5, false, 30), {
        onRemoteError: (e) => errors.push(e),
      })
      const hit = await withTimeout('0ms', () =>
        layered.get('h-zero', { taskId: 'pkg#build', command: 'echo produced' }),
      )
      expect([errors, hit?.source]).toEqual([[], 'remote'])
    })

    // A DTE worker's entry must come home: two stalled downloads from the
    // cache Worker failed a run whose every task passed (2026-11-25).
    it('getSaved() asks again past stalled downloads until one lands', async () => {
      await saveSample(makeLayered(), 'h-home')
      const whole = remote.store.get('h-home')!
      await wipeLocal()
      const errors: Error[] = []
      const stalling = trickling(whole, 1, true)
      const serving = trickling(whole, 1)
      let gets = 0
      const flaky: RemoteCacheLayer = {
        ...serving,
        get: (hash) => (++gets <= 3 ? stalling : serving).get(hash),
      }
      const layered = layeredOver(local, flaky, { onRemoteError: (e) => errors.push(e) })
      const entry = await withTimeout('20ms', () =>
        layered.getSaved('h-home', { taskId: 'pkg#build', command: 'echo produced' }),
      )
      expect([entry?.stdout, gets]).toEqual(['compiling…', 4])
      // The one key's failures are not more requests, nor its row's once it landed.
      // A worker saved it there: the footer counts it as the remote's save.
      expect(local.traffic.keys.get('h-home')).toEqual({
        uploading: 0,
        landed: true,
        failures: [],
      })
      layered.close()
      local = new Cache(cacheDir, undefined, undefined, undefined, undefined, undefined, TAR_STORE)
      expect(errors.map((e) => e.message)).toEqual([
        'download h-home failed: no bytes for 20 ms (run.pluginTimeout) — degraded to a miss',
      ])
    })

    // A body that broke off midway (a reset, the plugin's own pace floor)
    // failed a DTE run whose task passed on its worker (CI, 2026-12-04:
    // "3473408 bytes in 30000 ms, under 1 MiB a second").
    it('getSaved() asks again past a download that broke off', async () => {
      await saveSample(makeLayered(), 'h-broke')
      const whole = remote.store.get('h-broke')!
      await wipeLocal()
      let gets = 0
      const broken = (): Response =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(whole.slice(0, 8))
              c.error(new Error('8 bytes in 30000 ms, under 1 MiB a second'))
            },
          }),
        )
      const flaky: RemoteCacheLayer = {
        ...remote.layer,
        get: async (hash) =>
          ++gets === 1 ? { body: broken(), durationMs: 1 } : remote.layer.get(hash),
      }
      const errors: Error[] = []
      const layered = layeredOver(local, flaky, { onRemoteError: (e) => errors.push(e) })
      const entry = await withTimeout('20ms', () => layered.getSaved('h-broke'))
      expect([entry?.stdout, gets]).toEqual(['compiling…', 2])
      expect(errors.map((e) => e.message)).toEqual([
        'download h-broke failed: 8 bytes in 30000 ms, under 1 MiB a second',
      ])
    })

    // The pace floor breaks a body off only once its window passed, 30 s,
    // as long as the whole budget: the one ask spent it and none followed
    // (CI, 2026-12-04, on the fix above).
    it('getSaved() asks again past a body that broke off after the budget', async () => {
      await saveSample(makeLayered(), 'h-late-break')
      const whole = remote.store.get('h-late-break')!
      await wipeLocal()
      let gets = 0
      const broken = (): Response =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(c) {
              c.enqueue(whole.slice(0, 8))
              // Past the budget of ten 20 ms bounds; bytes keep it off a stall.
              for (let i = 0; i < 25; i++) {
                await Bun.sleep(10)
                c.enqueue(new Uint8Array(0))
              }
              c.error(new Error('8 bytes in 250 ms, under 1 MiB a second'))
            },
          }),
        )
      const flaky: RemoteCacheLayer = {
        ...remote.layer,
        get: async (hash) =>
          ++gets === 1 ? { body: broken(), durationMs: 1 } : remote.layer.get(hash),
      }
      const layered = layeredOver(local, flaky, { onRemoteError: () => {} })
      const entry = await withTimeout('20ms', () => layered.getSaved('h-late-break'))
      expect([entry?.stdout, gets]).toEqual(['compiling…', 2])
    })

    it('getSaved() asks again past a get that does not answer', async () => {
      await saveSample(makeLayered(), 'h-quiet')
      await wipeLocal()
      let gets = 0
      const quiet: RemoteCacheLayer = {
        ...remote.layer,
        get: (hash) => (++gets === 1 ? new Promise(() => {}) : remote.layer.get(hash)),
      }
      const layered = layeredOver(local, quiet, { onRemoteError: () => {} })
      const entry = await withTimeout('20ms', () => layered.getSaved('h-quiet'))
      expect([entry?.stdout, gets]).toEqual(['compiling…', 2])
    })

    // A lookup that gives a slow body up must not give up the saved
    // entry's pull of the same key beside it.
    it('getSaved() beside a get() of its key is not given up with it', async () => {
      await saveSample(makeLayered(), 'h-both')
      const whole = remote.store.get('h-both')!
      await wipeLocal()
      let gets = 0
      const half = Math.floor(whole.length / 2)
      const body = (rest: boolean): Response =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(c) {
              c.enqueue(whole.slice(0, half))
              if (!rest) return
              await Bun.sleep(150)
              c.enqueue(whole.slice(half))
              c.close()
            },
          }),
        )
      const slow: RemoteCacheLayer = {
        has: async () => ({}),
        // Too big to wait for against a 1 ms task: a lookup gives it up.
        hasMany: async (hs) =>
          new Map(hs.map((h) => [h, { size: whole.length * 1000, durationMs: 1 }])),
        get: async () => ({ body: body(++gets > 1), durationMs: 1 }),
        put: async () => {},
      }
      const layered = layeredOver(local, slow, { onRemoteError: () => {} })
      await layered.remoteHasMany(['h-both'])
      const [looked, saved] = await withTimeout('2s', async () => {
        const lookup = layered.get('h-both')
        while (gets === 0) await Bun.sleep(1)
        return Promise.all([lookup, layered.getSaved('h-both')])
      })
      expect([looked, saved?.stdout]).toEqual([null, 'compiling…'])
    })

    it('getSaved() asks no more past a refusal: it would come back the same', async () => {
      let gets = 0
      const refusing: RemoteCacheLayer = {
        has: async () => ({}),
        get: async () => {
          gets++
          throw new Error('GET said 401')
        },
        put: async () => {},
      }
      const layered = layeredOver(local, refusing, { onRemoteError: () => {} })
      expect(await withTimeout('20ms', () => layered.getSaved('h-401'))).toBeNull()
      expect(gets).toBe(1)
    })

    // A CDN may serve a 404 it cached before the worker's upload.
    it('getSaved() asks a remote that holds none once more, and takes what it then holds', async () => {
      await saveSample(makeLayered(), 'h-late')
      await wipeLocal()
      let gets = 0
      const late: RemoteCacheLayer = {
        ...remote.layer,
        get: async (hash) => (++gets === 1 ? null : remote.layer.get(hash)),
      }
      const layered = layeredOver(local, late, { onRemoteError: () => {} })
      const entry = await withTimeout('20ms', () => layered.getSaved('h-late'))
      expect([entry?.stdout, gets]).toEqual(['compiling…', 2])
    })

    it('getSaved() over a remote that always stalls gives up within its budget', async () => {
      await saveSample(makeLayered(), 'h-gone')
      const whole = remote.store.get('h-gone')!
      await wipeLocal()
      let gets = 0
      const stalling = trickling(whole, 1, true)
      const layered = layeredOver(
        local,
        { ...stalling, get: (hash) => (gets++, stalling.get(hash)) },
        { onRemoteError: () => {} },
      )
      const started = performance.now()
      expect(await withTimeout('20ms', () => layered.getSaved('h-gone'))).toBeNull()
      // Ten stall bounds of budget: a few asks, then the miss, never a hang.
      expect(gets).toBeGreaterThan(2)
      expect(performance.now() - started).toBeLessThan(2000)
    })

    it('getSaved() asks a remote that holds none once more only', async () => {
      let gets = 0
      const empty: RemoteCacheLayer = {
        has: async () => null,
        get: async () => (gets++, null),
        put: async () => {},
      }
      const layered = layeredOver(local, empty, { onRemoteError: () => {} })
      expect(await withTimeout('20ms', () => layered.getSaved('h-none'))).toBeNull()
      expect(gets).toBe(2)
    })

    it('getSaved() asks no more for bytes that did not read back', async () => {
      let gets = 0
      const corrupt: RemoteCacheLayer = {
        has: async () => ({}),
        get: async () => (gets++, { body: new Blob(['not an archive']), durationMs: 1 }),
        put: async () => {},
      }
      const layered = layeredOver(local, corrupt, { onRemoteError: () => {} })
      expect(await withTimeout('20ms', () => layered.getSaved('h-bad'))).toBeNull()
      expect(gets).toBe(1)
    })

    it('getSaved() asks no more a remote that turned itself off', async () => {
      let gets = 0
      const off = {
        off: false,
        has: async () => ({}),
        get: async () => {
          gets++
          off.off = true
          return undefined
        },
        put: async () => {},
      }
      const layered = layeredOver(local, off, { onRemoteError: () => {} })
      expect(await withTimeout('20ms', () => layered.getSaved('h-off'))).toBeNull()
      expect(gets).toBe(1)
    })
  })

  it('get() that resolves the pre-stream bytes shape is refused, naming the new one', async () => {
    // No bytes union (streaming-remote-2026-09): a layer still resolving
    // `{ body: Uint8Array }` is an unported plugin, refused at the boundary
    // though Bun.write would happily take the bytes.
    await saveSample(makeLayered(), 'h-old')
    await wipeLocal()
    const errors: Error[] = []
    const old = {
      has: async () => ({}),
      get: async () => ({ body: remote.store.get('h-old')!.slice(), durationMs: 1 }),
      put: async () => {},
    } as unknown as RemoteCacheLayer
    const layered = layeredOver(local, old, { onRemoteError: (e) => errors.push(e) })
    expect(await layered.get('h-old', { taskId: 'pkg#build', command: 'tsc' })).toBeNull()
    expect(errors.map((e) => e.message)).toEqual([
      'download h-old failed: remote cache layer returned an invalid result: get() resolved body is a Uint8Array (expected { body: Blob | Response, durationMs } or null) — a plugin bug, degraded to a miss',
    ])
    expect(await local.has('h-old')).toBeNull()
  })

  for (const kind of ['blob', 'response'] as const) {
    it(`get() ingests a remote body resolved as a ${kind}`, async () => {
      await saveSample(makeLayered(), `h-${kind}`)
      await wipeLocal()
      remote.bodyKind = kind
      const errors: Error[] = []
      const layered = makeLayered({ onRemoteError: (e) => errors.push(e) })
      const hit = await layered.get(`h-${kind}`, { taskId: 'pkg#build', command: 'echo produced' })
      expect(errors).toEqual([])
      expect(hit?.source).toBe('remote')
      expect(hit?.stdout).toBe('compiling…')
      expect(hit?.outputFiles).toEqual(['dist/out.txt'])
    })
  }

  // A socket that drops mid-body leaves Bun.write's partial file behind it;
  // the second shape (a body that ends early but cleanly) is validation's
  // to refuse. The third is a plugin checking bytes as they pass (a digest,
  // a signature) that refuses after the last one. Nothing may outlive the
  // miss in the cache dir.
  for (const cut of ['errors', 'ends early', 'fails its check at the end'] as const) {
    it(`get() degrades a Response body that ${cut} mid-artifact to a miss, leaving no temp`, async () => {
      await saveSample(makeLayered(), 'h-cut')
      const whole = remote.store.get('h-cut')!
      await wipeLocal()
      const errors: Error[] = []
      const cutting = {
        has: async () => ({}),
        get: async () => ({
          body: new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                if (cut === 'fails its check at the end') {
                  c.enqueue(whole)
                  c.error(new Error('signature does not match'))
                  return
                }
                c.enqueue(whole.slice(0, whole.byteLength >> 1))
                if (cut === 'errors') c.error(new Error('socket dropped'))
                else c.close()
              },
            }),
          ),
          durationMs: 1,
        }),
        put: async () => {},
      } satisfies RemoteCacheLayer
      const layered = layeredOver(local, cutting, { onRemoteError: (e) => errors.push(e) })
      expect(await layered.get('h-cut', { taskId: 'pkg#build', command: 'tsc' })).toBeNull()
      expect(errors).toHaveLength(1)
      expect(await local.has('h-cut')).toBeNull()
      expect((await readdir(cacheDir)).filter((f) => f.startsWith('h-cut'))).toEqual([])
    })
  }

  it('hasMany() that resolves an array is named and read as no batch info', async () => {
    const errors: Error[] = []
    const shaped = {
      has: async () => null,
      hasMany: async () => ['h-a'],
      get: async () => null,
      put: async () => {},
    } as unknown as RemoteCacheLayer
    const layered = layeredOver(local, shaped, { onRemoteError: (e) => errors.push(e) })
    expect(await layered.remoteHasMany(['h-a', 'h-b'])).toBeNull()
    expect(errors.map((e) => e.message)).toEqual([
      'probe of 2 artifacts failed: remote cache layer returned an invalid result: hasMany() resolved an array (expected a Map of the hashes present, or null) — a plugin bug, degraded to a miss',
    ])
  })

  it('get() returns null when both local and remote miss', async () => {
    const layered = makeLayered()
    expect(await layered.get('h-nowhere')).toBeNull()
  })

  it('get() suppresses remote errors and returns null', async () => {
    remote.failAll = true
    const layered = makeLayered()
    expect(await layered.get('h-fail')).toBeNull()
  })

  it('remoteHasMany() returns the remotely-present subset in one call', async () => {
    remote.store.set('h-a', new Uint8Array([1]))
    remote.store.set('h-c', new Uint8Array([1]))
    const layered = makeLayered()
    const present = await layered.remoteHasMany(['h-a', 'h-b', 'h-c'])
    expect(present).not.toBeNull()
    expect([...(present?.keys() ?? [])].sort()).toEqual(['h-a', 'h-c'])
    expect(remote.hasManyCalls).toBe(1)
  })

  it('remoteHasMany() returns null when the remote layer cannot batch', async () => {
    delete (remote.layer as { hasMany?: unknown }).hasMany
    const layered = makeLayered()
    expect(await layered.remoteHasMany(['h-a'])).toBeNull()
  })

  // Main f71b377 (2026-10-23): no batch answer, and the run planned as if
  // nothing were held. Asked key by key, the answer is complete; one
  // failed probe leaves it unknown, never a miss.
  it('remoteHasEach() asks a remote with no batch answer each key; a failure is no answer', async () => {
    delete (remote.layer as { hasMany?: unknown }).hasMany
    remote.store.set('h-a', new Uint8Array([1]))
    const layered = makeLayered()
    expect([...((await layered.remoteHasEach(['h-a', 'h-b'], 4)) ?? new Map()).keys()]).toEqual([
      'h-a',
    ])
    remote.failAll = true
    expect(await makeLayered().remoteHasEach(['h-a', 'h-b'], 4)).toBeNull()
  })

  it('remoteHasMany() returns null and reports the error when hasMany throws', async () => {
    remote.failAll = true
    const errors: Error[] = []
    const layered = makeLayered({ onRemoteError: (e) => errors.push(e) })
    expect(await layered.remoteHasMany(['h-a'])).toBeNull()
    expect(errors).toHaveLength(1)
  })

  it('remoteHasMany() returns null when remote reads are disabled by policy', async () => {
    const layered = layeredOver(local, remote.layer, {
      policy: { localRead: true, localWrite: true, remoteRead: false, remoteWrite: true },
      onRemoteError: () => {},
    })
    expect(await layered.remoteHasMany(['h-a'])).toBeNull()
    expect(remote.hasManyCalls).toBe(0)
  })

  it('prefetch() with remote reads off pulls nothing: no remote GET, false', async () => {
    // The policy gate on `prefetch` (`if (!this.policy.remoteRead) return
    // false`) survived the whole core suite with `remoteHasMany`'s twin
    // held (item 641): a `--cache-policy` that turns remote reads off must leave
    // the prefetch pass, not only the lazy get, off the wire.
    await saveSample(makeLayered(), 'h-off')
    await wipeLocal()
    const layered = layeredOver(local, remote.layer, {
      policy: { localRead: true, localWrite: true, remoteRead: false, remoteWrite: true },
      onRemoteError: () => {},
    })
    expect(await layered.prefetch('h-off', { taskId: 'pkg#build', command: 'x' })).toBe(false)
    expect(remote.gets).toBe(0)
  })

  it('get() with remote reads off is a plain local miss: no remote GET, null', async () => {
    await saveSample(makeLayered(), 'h-off')
    await wipeLocal()
    const layered = layeredOver(local, remote.layer, {
      policy: { localRead: true, localWrite: true, remoteRead: false, remoteWrite: true },
      onRemoteError: () => {},
    })
    expect(await layered.get('h-off', { taskId: 'pkg#build', command: 'x' })).toBeNull()
    expect(remote.gets).toBe(0)
  })

  it('save() with remote writes off uploads nothing: local entry, no remote PUT', async () => {
    // The write twin of the two read gates (item 641): `--cache-policy` turning
    // remote writes off must leave the upload pool idle, and the local
    // save still lands. Deleting the gate survived the whole core suite
    // (item 642).
    const layered = layeredOver(local, remote.layer, {
      policy: { localRead: true, localWrite: true, remoteRead: true, remoteWrite: false },
      onRemoteError: () => {},
    })
    await saveSample(layered, 'h-nowrite')
    await layered.drainUploads()
    expect(remote.puts).toBe(0)
    expect(remote.store.has('h-nowrite')).toBe(false)
    expect(await local.has('h-nowrite')).toBe('local')
  })

  it('save() under --force over a held local entry uploads this run’s outputs, not the old ones', async () => {
    // The old entry went up to a remote that held none: an old build, or a
    // corrupt one, which a remote that never replaces a key kept for good.
    await saveSample(local, 'h-kept')
    local.close()
    local = new Cache(
      cacheDir,
      { read: false, write: true },
      undefined,
      undefined,
      undefined,
      undefined,
      TAR_STORE,
    )
    const outFile = path.join(projectDir, 'dist', 'out.txt')
    await writeFile(outFile, 'this run')
    const forced = layeredOver(local, remote.layer, {
      policy: { localRead: false, localWrite: true, remoteRead: false, remoteWrite: true },
    })
    await forced.save({
      hash: 'h-kept',
      projectDir,
      outputFiles: [outFile],
      entry: { taskId: 'pkg#build', command: 'echo produced', durationMs: 5, stdout: '' },
    })
    await forced.drainUploads()
    await wipeLocal()
    await rm(path.join(projectDir, 'dist'), { recursive: true })
    const layered = makeLayered()
    expect(await layered.get('h-kept', { taskId: 'pkg#build', command: 'x' })).not.toBeNull()
    await layered.restoreOutputs('h-kept', projectDir)
    expect(await Bun.file(outFile).text()).toBe('this run')
  })

  it('save() with local writes off: a pack that throws is reported and skipped, never thrown', async () => {
    // With local writes off the bytes are packed NOW (there is no on-disk
    // artifact to read later); a pack that fails is a remote-side loss,
    // not the task's — reported, no PUT, the task already succeeded.
    // Deleting the catch survived the whole core suite (item 642).
    const errors: Error[] = []
    const writeless = new Cache(
      path.join(workspaceRoot, '.vx', 'nowrite-pack'),
      {
        read: true,
        write: false,
      },
      undefined,
      undefined,
      undefined,
      undefined,
      TAR_STORE,
    )
    const layered = layeredOver(writeless, remote.layer, {
      policy: { localRead: true, localWrite: false, remoteRead: true, remoteWrite: true },
      onRemoteError: (e) => errors.push(e),
    })
    const pack = spyOn(writeless, 'packArtifactBytes').mockRejectedValue(new Error('pack exploded'))
    try {
      await saveSample(layered, 'h-pack')
      await layered.drainUploads()
    } finally {
      pack.mockRestore()
      writeless.close()
    }
    expect(errors.map((e) => e.message)).toEqual(['upload h-pack failed: pack exploded'])
    expect(remote.puts).toBe(0)
  })

  // Each stopped run left its builds in the OS temp, which nothing cleans.
  it('a stopped run with local writes off leaves no packed build behind', async () => {
    const writeless = new Cache(path.join(workspaceRoot, '.vx', 'nowrite-stop'), {
      read: true,
      write: false,
    })
    const started = Promise.withResolvers<void>()
    const hung: RemoteCacheLayer = {
      has: async () => null,
      get: async () => null,
      put: () => (started.resolve(), new Promise(() => {})),
    }
    const layered = layeredOver(writeless, hung, {
      policy: { localRead: true, localWrite: false, remoteRead: true, remoteWrite: true },
    })
    const left = async () =>
      (await readdir(os.tmpdir())).filter((f) => f.startsWith(`vx-upload-${process.pid}-`))
    const outFile = path.join(projectDir, 'out.txt')
    await writeFile(outFile, 'x')
    try {
      for (const hash of ['h-one', 'h-two'])
        await layered.save({
          hash,
          projectDir,
          outputFiles: [outFile],
          entry: { taskId: 'pkg#build', command: 'c', durationMs: 1, stdout: '' },
        })
      expect((await left()).length).toBe(2)
      const drained = layered.drainUploads()
      await started.promise
      layered.stopUploads()
      await drained
      expect(await left()).toEqual([])
    } finally {
      writeless.close()
    }
  })

  it('markRemoteAbsent() makes a later get() a miss with NO remote GET', async () => {
    const layered = makeLayered()
    layered.markRemoteAbsent(['h-gone'])
    expect(await layered.get('h-gone', { taskId: 'pkg#build', command: 'x' })).toBeNull()
    // The batch probe already said "absent" — the lazy get must not re-probe.
    expect(remote.gets).toBe(0)
  })

  it('getSaved() reads past a probe’s absence and the read policy', async () => {
    // An agent saves it after the run's probe found it absent.
    await saveSample(makeLayered(), 'h-agent')
    const bytes = remote.store.get('h-agent')!
    remote.store.delete('h-agent')
    await wipeLocal()
    const layered = makeLayered()
    expect((await layered.remoteHasMany(['h-agent']))?.size).toBe(0)
    remote.store.set('h-agent', bytes)
    expect(await layered.get('h-agent')).toBeNull()
    expect(await layered.getSaved('h-agent')).not.toBeNull()
    // `--force` reads no remote: an agent's entry still comes back.
    await wipeLocal()
    const forced = layeredOver(local, remote.layer, {
      policy: { localRead: false, localWrite: true, remoteRead: false, remoteWrite: true },
    })
    expect(await forced.get('h-agent')).toBeNull()
    expect(await forced.getSaved('h-agent')).not.toBeNull()
  })

  // docker() workers share the run's store: the run restored a worker's
  // entry from it, then saved and uploaded it again (2026-11-25).
  it('a save of an entry getSaved() found here asks the remote before an upload', async () => {
    const layered = makeLayered()
    expect((await layered.remoteHasMany(['h-worker', 'h-here']))?.size).toBe(0)
    // A worker saves and uploads one; the other reaches this store alone.
    await saveSample(makeLayered(), 'h-worker')
    await saveSample(local, 'h-here')
    expect(remote.puts).toBe(1)
    const outFile = path.join(projectDir, 'dist', 'out.txt')
    const entry = { taskId: 'pkg#build', command: 'echo produced', durationMs: 5, stdout: '' }
    for (const hash of ['h-worker', 'h-here']) {
      expect(await layered.getSaved(hash)).not.toBeNull()
      await layered.save({ hash, projectDir, outputFiles: [outFile], entry, absent: true })
    }
    await layered.drainUploads()
    expect([remote.puts, [...remote.store.keys()].sort()]).toEqual([2, ['h-here', 'h-worker']])
  })

  it('markRemoteAbsent() does not clobber an in-flight pull', async () => {
    // Seed a REAL artifact remotely, then hold the pull open mid-flight.
    await saveSample(makeLayered(), 'h-race')
    await wipeLocal()
    const layered = makeLayered()
    remote.getLatencyMs = 40
    const pull = layered.prefetch('h-race', { taskId: 'pkg#build', command: 'echo produced' })
    // A late batch verdict must NOT overwrite the pending pull with `false`.
    layered.markRemoteAbsent(['h-race'])
    expect(await pull).toBe(true)
    expect(await local.get('h-race')).not.toBeNull()
  })

  it('a get() issued while a pull is in flight waits for it, after markRemoteAbsent too', async () => {
    // The pull's own promise survives the clobber either way; what a late
    // `false` would break is the get() that joins the pull mid-flight.
    await saveSample(makeLayered(), 'h-join')
    await wipeLocal()
    const layered = makeLayered()
    remote.getLatencyMs = 40
    const pull = layered.prefetch('h-join', { taskId: 'pkg#build', command: 'echo produced' })
    layered.markRemoteAbsent(['h-join'])
    const hit = await layered.get('h-join', { taskId: 'pkg#build', command: 'echo produced' })
    expect(hit?.source).toBe('remote')
    expect(await pull).toBe(true)
  })

  it('a get() between a pull writing its row and the pull settling is a remote hit', async () => {
    // The row lands a tick before the pull settles: a get() then read it
    // as a local hit, so a remote hit said `cache-hit` (vx-cache's own
    // run test met it on a fast loopback).
    await saveSample(makeLayered(), 'h-tick')
    await wipeLocal()
    const layered = makeLayered()
    const written = Promise.withResolvers<void>()
    const ingest = local.ingest.bind(local)
    local.ingest = async (...a: Parameters<typeof ingest>) => {
      const r = await ingest(...a)
      written.resolve()
      await Bun.sleep(30)
      return r
    }
    try {
      const pull = layered.prefetch('h-tick', { taskId: 'pkg#build', command: 'echo produced' })
      await written.promise
      const hit = await layered.get('h-tick', { taskId: 'pkg#build', command: 'echo produced' })
      expect(hit?.source).toBe('remote')
      expect(await pull).toBe(true)
    } finally {
      local.ingest = ingest
    }
  })

  it('a get() while the batch probe is out GETs at once, not after the probe', async () => {
    // Waiting cost a remote hit two round-trips, the probe then the GET:
    // ~300 ms an up-to-date task on CI.
    await saveSample(makeLayered(), 'h-eager')
    await wipeLocal()
    const answer = Promise.withResolvers<Map<string, object>>()
    const layered = layeredOver(local, { ...remote.layer, hasMany: () => answer.promise })
    const probe = layered.remoteHasMany(['h-eager'])
    const hit = await layered.get('h-eager', { taskId: 'pkg#build', command: 'echo produced' })
    expect(hit?.source).toBe('remote')
    answer.resolve(new Map([['h-eager', {}]]))
    expect((await probe)?.size).toBe(1)
    expect(remote.gets).toBe(1)
  })

  it("the pulled entry carries the caller's task id, and the upload the entry's duration", async () => {
    const metas: Array<{ durationMs?: number; taskId?: string }> = []
    const layer: RemoteCacheLayer = {
      ...remote.layer,
      put: async (hash, body, meta) => {
        metas.push({ ...meta })
        await remote.layer.put(hash, body, meta)
      },
    }
    const saver = layeredOver(local, layer, { onRemoteError: () => {} })
    await saveSample(saver, 'h-meta')
    expect(metas).toEqual([{ durationMs: 5, taskId: 'pkg#build' }])
    await wipeLocal()
    const hit = await makeLayered().get('h-meta', { taskId: 'app#build', command: 'x' })
    expect(hit?.taskId).toBe('app#build')
  })

  it('has() with remote reads off never probes the remote', async () => {
    await saveSample(makeLayered(), 'h-probe')
    await wipeLocal()
    const layered = layeredOver(local, remote.layer, {
      policy: { localRead: true, localWrite: true, remoteRead: false, remoteWrite: true },
      onRemoteError: () => {},
    })
    remote.heads = 0
    expect(await layered.has('h-probe')).toBeNull()
    expect(remote.heads).toBe(0)
  })

  it('remoteHasMany() reads a hasMany() that resolves undefined as no batch info', async () => {
    const layered = layeredOver(
      local,
      { ...remote.layer, hasMany: async () => undefined as unknown as Map<string, never> },
      { onRemoteError: () => {} },
    )
    expect(await layered.remoteHasMany(['h1'])).toBeNull()
  })

  it.each([
    [3, 3],
    [undefined, networkConcurrency()],
  ])(
    'runs cache.concurrency.upload %p uploads at once (%p), and the next waits',
    async (cap, at) => {
      let release!: () => void
      remote.putGate = new Promise<void>((r) => (release = r))
      const layered = makeLayered(cap === undefined ? {} : { uploadConcurrency: cap })
      const outFile = path.join(projectDir, 'dist', 'out.txt')
      await mkdir(path.dirname(outFile), { recursive: true })
      for (let i = 0; i <= at; i++) {
        await writeFile(outFile, `produced-${i}`)
        await layered.save({
          hash: `h-pool-${i}`,
          projectDir,
          outputFiles: [outFile],
          entry: { taskId: 'pkg#build', command: 'x', durationMs: 1, stdout: '' },
        })
        void layered.uploaded(`h-pool-${i}`)
      }
      await Bun.sleep(0)
      expect(remote.puts).toBe(at)
      release()
      await layered.drainUploads()
      expect(remote.puts).toBe(at + 1)
    },
  )

  it('save() holds its upload until the drain, and discard() drops it', async () => {
    // The sweep once a run's graph is done may discard an entry: a remote
    // that took it at save would serve another machine bytes no key names.
    const layered = makeLayered()
    const outFile = path.join(projectDir, 'dist', 'out.txt')
    await mkdir(path.dirname(outFile), { recursive: true })
    for (const hash of ['h-kept', 'h-dropped']) {
      await writeFile(outFile, hash)
      await layered.save({
        hash,
        projectDir,
        outputFiles: [outFile],
        entry: { taskId: 'pkg#build', command: 'x', durationMs: 1, stdout: '' },
      })
    }
    await Bun.sleep(5)
    expect(remote.puts).toBe(0)
    await layered.discard('h-dropped')
    await layered.drainUploads()
    expect(remote.puts).toBe(1)
    expect(await layered.uploaded('h-kept')).toBe(true)
    expect(await layered.uploaded('h-dropped')).toBe(false)
  })

  it('drainUploads() waits for an upload still running once the queue is empty', async () => {
    const gates = new Map<string, () => void>()
    const done: string[] = []
    const layered = layeredOver(local, {
      ...remote.layer,
      async put(hash) {
        await new Promise<void>((r) => gates.set(hash, r))
        done.push(hash)
      },
    })
    const outFile = path.join(projectDir, 'dist', 'out.txt')
    await mkdir(path.dirname(outFile), { recursive: true })
    for (const hash of ['h-a', 'h-b']) {
      await writeFile(outFile, hash)
      await layered.save({
        hash,
        projectDir,
        outputFiles: [outFile],
        entry: { taskId: 'pkg#build', command: 'x', durationMs: 1, stdout: '' },
      })
      void layered.uploaded(hash)
    }
    while (gates.size < 2) await Bun.sleep(1)
    let drained = false
    const drain = layered.drainUploads().then(() => (drained = true))
    gates.get('h-a')!()
    while (done.length < 1) await Bun.sleep(1)
    await Bun.sleep(5)
    expect(drained).toBe(false)
    gates.get('h-b')!()
    await drain
    expect(done).toEqual(['h-a', 'h-b'])
  })

  it('an onRemoteError that throws still degrades the call to a miss', async () => {
    remote.failAll = true
    const layered = makeLayered({
      onRemoteError: () => {
        throw new Error('sink broke')
      },
    })
    expect(await layered.get('h-sink')).toBeNull()
    expect(await layered.has('h-sink')).toBeNull()
  })

  it('an artifact gone between its ingest and the read is a miss, not a hit', async () => {
    await saveSample(makeLayered(), 'h-gone')
    await wipeLocal()
    const layered = makeLayered()
    const read = local.getIngested.bind(local)
    // A concurrent prune on a shared cache dir removes the artifact.
    spyOn(local, 'getIngested').mockImplementation(async (hash) => {
      removeStoredArtifact(local, hash)
      return read(hash)
    })
    expect(await layered.get('h-gone')).toBeNull()
  })

  it('key() is identical to local.key()', async () => {
    const layered = makeLayered()
    const input = {
      taskId: 'pkg#build',
      vxVersion: '0.0.0',
      taskConfigHash: 'cfg',
      envValues: [] as Array<[string, string]>,
      inputFiles: [],
      workspaceRoot,
      upstreamHashes: [],
    }
    expect(await layered.key(input)).toBe(await local.key(input))
  })

  it('prefetch() pulls a remote-only artifact into local, and a later get() is a remote-source hit', async () => {
    await saveSample(makeLayered(), 'h-pf')
    await wipeLocal()
    const layered = makeLayered()

    const pulled = await layered.prefetch('h-pf', { taskId: 'pkg#build', command: 'echo produced' })
    expect(pulled).toBe(true)
    // The artifact is now materialized locally.
    expect(await local.get('h-pf')).not.toBeNull()

    // get() after a prefetch still reports source='remote' (this lookup
    // was served by the remote layer) and fires NO new remote GET.
    const getsBefore = remote.gets
    const hit = await layered.get('h-pf', { taskId: 'pkg#build', command: 'echo produced' })
    expect(hit?.source).toBe('remote')
    expect(remote.gets).toBe(getsBefore)
  })

  it('prefetch() skips the remote GET when local ALREADY has the artifact (warm-local run)', async () => {
    // A configured remote + a warm local (a prior run already materialized
    // the artifact). prefetch() must mirror get()/has()'s local-first check:
    // there is nothing to warm, so it fires NO remote GET and — crucially —
    // does NOT flip provenance. Marking a purely-local warm hit as
    // `cache-hit-remote` would inflate the remote hit-rate signal (and, on a
    // 1000-task warm run, re-download every artifact the local cache holds).
    const layered = makeLayered()
    await saveSample(layered, 'h-warm') // both local + remote hold it
    expect(await local.get('h-warm')).not.toBeNull()
    remote.gets = 0 // reset after the save's upload

    const pulled = await layered.prefetch('h-warm', {
      taskId: 'pkg#build',
      command: 'echo produced',
    })
    expect(pulled).toBe(true) // available in local — but via NO remote GET
    expect(remote.gets).toBe(0) // NO redundant remote download

    // The subsequent lookup is a LOCAL hit, not a mislabeled remote one.
    const hit = await layered.get('h-warm', { taskId: 'pkg#build', command: 'echo produced' })
    expect(hit?.source).toBe('local')
    expect(remote.gets).toBe(0)
  })

  it('prefetch() returns false on a remote miss (degrades, never throws)', async () => {
    const layered = makeLayered()
    expect(await layered.prefetch('h-absent', { taskId: 'pkg#x', command: 'c' })).toBe(false)
  })

  it('prefetch() + get() issue AT MOST ONE remote GET per hash', async () => {
    await saveSample(makeLayered(), 'h-once')
    await wipeLocal()

    // Inject latency so prefetch is still in flight when get() arrives —
    // this is the race the inflight map must collapse to one GET. The
    // guard FAILS at 2 if the de-dup is removed.
    remote.getLatencyMs = 60
    remote.gets = 0
    const layered = makeLayered()

    // Kick off prefetch (in flight), then immediately get() the same hash.
    const pf = layered.prefetch('h-once', { taskId: 'pkg#build', command: 'echo produced' })
    const hit = await layered.get('h-once', { taskId: 'pkg#build', command: 'echo produced' })
    await pf
    expect(hit?.source).toBe('remote')
    expect(remote.gets).toBe(1)
  })

  it('prefetch-miss does not trigger a SECOND remote GET on the following get()', async () => {
    const layered = makeLayered()
    expect(await layered.prefetch('h-pm', { taskId: 'pkg#x', command: 'c' })).toBe(false)
    const hit = await layered.get('h-pm', { taskId: 'pkg#x', command: 'c' })
    expect(hit).toBeNull()
    // The prefetch already probed remote and found nothing; get() must
    // reuse that result, not probe again.
    expect(remote.gets).toBe(1)
  })

  it('prefetch() is idempotent — two concurrent prefetches share one remote GET', async () => {
    await saveSample(makeLayered(), 'h-dup')
    await wipeLocal()

    remote.getLatencyMs = 40
    remote.gets = 0
    const layered = makeLayered()

    const [a, b] = await Promise.all([
      layered.prefetch('h-dup', { taskId: 'pkg#build', command: 'echo produced' }),
      layered.prefetch('h-dup', { taskId: 'pkg#build', command: 'echo produced' }),
    ])
    expect(a).toBe(true)
    expect(b).toBe(true)
    expect(remote.gets).toBe(1)
  })

  it('save() resolves before a slow remote PUT completes; drainUploads() completes it', async () => {
    // Gate the PUT: the stub holds every PUT open until we release it.
    let releasePut!: () => void
    remote.putGate = new Promise<void>((resolve) => {
      releasePut = resolve
    })
    const layered = makeLayered()

    const outFile = path.join(projectDir, 'dist', 'out.txt')
    await mkdir(path.dirname(outFile), { recursive: true })
    await writeFile(outFile, 'slow-put')
    // save() must return while the PUT is still gated open — the upload
    // is off the task's critical path.
    await layered.save({
      hash: 'h-slow-put',
      projectDir,
      outputFiles: [outFile],
      entry: { taskId: 'pkg#build', command: 'c', durationMs: 1, stdout: '' },
    })
    void layered.uploaded('h-slow-put')
    // Wait for the background job to fire the request rather than assuming
    // it fits in a fixed pause: under a loaded gate 20 ms did not, and the
    // assertion read as "the upload never started" (2026-09-05).
    const deadline = Date.now() + 5_000
    while (!remote.putStarted && Date.now() < deadline) await Bun.sleep(5)
    expect(remote.putStarted).toBe(true)
    expect(remote.putFinished).toBe(false)
    // Local landed synchronously regardless of the in-flight upload.
    expect(await local.get('h-slow-put')).not.toBeNull()

    const drain = layered.drainUploads()
    releasePut()
    await drain
    expect(remote.putFinished).toBe(true)
  })

  it('a queued upload holds no artifact bytes — it reads them when the PUT runs', async () => {
    // cache.concurrency.upload bounds sockets, not memory: a queued closure that
    // captured its own artifact keeps the WHOLE backlog resident, so peak
    // RSS scaled with total miss artifact bytes. Proving non-retention
    // WITHOUT an RSS assertion: stall the pool, save, then delete the local
    // artifacts. Bytes captured at save time would still upload; bytes read
    // at PUT time cannot. Deleting stands in for the documented racer, a
    // concurrent `vx cache clean`.
    let releasePut!: () => void
    remote.putGate = new Promise<void>((resolve) => {
      releasePut = resolve
    })
    const errors: Error[] = []
    const layered = makeLayered({ onRemoteError: (e) => errors.push(e), uploadConcurrency: 4 })

    // One more save than the pool can run at once, so some genuinely queue.
    const queuedHashes = ['h-q0', 'h-q1', 'h-q2', 'h-q3', 'h-q4', 'h-q5']
    for (const hash of queuedHashes) {
      const outFile = path.join(projectDir, 'dist', `${hash}.txt`)
      await mkdir(path.dirname(outFile), { recursive: true })
      await writeFile(outFile, `produced-${hash}`)
      // save() must not block on the gated pool — the upload is off the
      // task's critical path whether or not the bytes are read here.
      await layered.save({
        hash,
        projectDir,
        outputFiles: [outFile],
        entry: { taskId: 'pkg#build', command: 'c', durationMs: 1, stdout: '' },
      })
    }
    await Bun.sleep(20)
    // Every artifact landed locally; only the uploads are backed up.
    for (const hash of queuedHashes) expect(await local.get(hash)).not.toBeNull()

    // Remove the artifacts the still-queued uploads have not read yet. Only
    // the artifacts.
    for (const hash of queuedHashes) removeStoredArtifact(local, hash)

    const drain = layered.drainUploads()
    releasePut()
    await drain

    // Only the uploads already RUNNING when the artifacts vanished could
    // have read their bytes; every queued one found nothing to send.
    expect(remote.store.size).toBeLessThan(queuedHashes.length)
    expect(errors.length).toBeGreaterThan(0)
    // And the vanished artifact never failed anything — the never-fail
    // contract covers the deferred read too.
    expect(errors.every((e) => e instanceof Error)).toBe(true)
  })

  it('the upload job hands put() a file-backed Blob over the local artifact', async () => {
    // A path, not a buffer: the plugin streams it and never holds it whole.
    // The path is a private name for the artifact, gone once the PUT ends.
    const layered = makeLayered()
    await saveSample(layered, 'h-file', true)
    const names = remote.putBodies.map((b) => (b as { name?: unknown }).name)
    expect(names).toHaveLength(1)
    expect(String(names[0]).startsWith(`${local.outputsPath('h-file')}.tmp-`)).toBe(true)
    expect(await readdir(cacheDir)).not.toContain(path.basename(String(names[0])))
  })

  it("an inline artifact's upload body is its bytes, read when the job runs", async () => {
    const layered = makeLayered()
    await saveSample(layered, 'h-inline')
    expect(isInline(local, 'h-inline')).toBe(true)
    expect(remote.putBodies).toHaveLength(1)
    expect(Buffer.from(await remote.putBodies[0]!.bytes())).toEqual(
      Buffer.from(storedArtifact(local, 'h-inline')!),
    )
  })

  // Test 9 of docs/design/cache-save-cpu-2026-10.md for the inline artifact;
  // the file's pin is a private link.
  for (const where of ['inline', 'file'] as const) {
    it(`a re-save of the key during an upload leaves every read of its ${where} body the same`, async () => {
      // A plugin reads its body twice (a digest pass, then the bytes); a
      // body opened by the live path read the re-save's bytes the second time.
      let midPut!: () => void
      const reading = new Promise<void>((resolve) => {
        midPut = resolve
      })
      let resume!: () => void
      const gate = new Promise<void>((resolve) => {
        resume = resolve
      })
      const reads: string[] = []
      const errors: Error[] = []
      const layered = layeredOver(
        local,
        {
          ...remote.layer,
          async put(_hash, body) {
            reads.push(Buffer.from(await body.bytes()).toString('hex'))
            midPut()
            await gate
            reads.push(Buffer.from(await body.bytes()).toString('hex'))
          },
        },
        { onRemoteError: (e) => errors.push(e) },
      )
      const outFile = path.join(projectDir, 'dist', 'out.txt')
      await mkdir(path.dirname(outFile), { recursive: true })
      const pad =
        where === 'file' ? crypto.getRandomValues(new Uint8Array(48 * 1024)) : new Uint8Array(0)
      const save = async (cache: Cache | LayeredCache, text: string) => {
        await writeFile(outFile, Buffer.concat([Buffer.from(text), pad]))
        await cache.save({
          hash: 'h-resave',
          projectDir,
          outputFiles: [outFile],
          entry: { taskId: 'pkg#build', command: 'c', durationMs: 1, stdout: '' },
        })
      }
      await save(layered, 'first')
      void layered.uploaded('h-resave')
      await reading
      expect(isInline(local, 'h-resave')).toBe(where === 'inline')
      const firstBytes = Buffer.from(storedArtifact(local, 'h-resave')!)
      // An entry is immutable, so only a writer that checked before the
      // first save landed (another process) re-saves the key: its row is
      // dropped here to stand for that race.
      indexDb(local).run('DELETE FROM entries WHERE hash = ?', ['h-resave'])
      indexDb(local).run('DELETE FROM artifacts WHERE hash = ?', ['h-resave'])
      await save(local, 'second, longer than the first')
      expect(Buffer.from(storedArtifact(local, 'h-resave')!)).not.toEqual(firstBytes)
      resume()
      await layered.drainUploads()
      expect(errors).toEqual([])
      expect(reads).toEqual([firstBytes.toString('hex'), firstBytes.toString('hex')])
    })
  }

  it('save() still packs in memory when local writes are disabled', async () => {
    // Control for the deferred read: with `--cache-policy=local:,remote:rw` there
    // is no on-disk artifact to read later, so those bytes MUST be captured
    // during save() while the task's outputs are still on disk. Must behave
    // identically before and after the deferral.
    const writeless = new Cache(
      path.join(workspaceRoot, '.vx', 'nowrite'),
      {
        read: false,
        write: false,
      },
      undefined,
      undefined,
      undefined,
      undefined,
      TAR_STORE,
    )
    try {
      const layered = layeredOver(writeless, remote.layer, { onRemoteError: () => {} })
      const outFile = path.join(projectDir, 'dist', 'packed.txt')
      await mkdir(path.dirname(outFile), { recursive: true })
      await writeFile(outFile, 'packed-in-memory')
      await layered.save({
        hash: 'h-packed',
        projectDir,
        outputFiles: [outFile],
        entry: { taskId: 'pkg#build', command: 'c', durationMs: 1, stdout: '' },
      })
      // Deleting the outputs after save() must not affect the upload: the
      // bytes were already packed.
      await rm(outFile)
      await layered.drainUploads()
      expect(remote.store.get('h-packed')!.byteLength).toBeGreaterThan(0)
    } finally {
      writeless.close()
    }
  })

  it('a packed upload waits in a temp file no other process can hold the name of', async () => {
    // Two containers sharing a temp folder are often the same pid: each wrote
    // the other's `vx-upload-<pid>-1`, and one key was sent the other's bytes.
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'vx-spill-'))
    const theirs = Array.from({ length: 200 }, (_, i) =>
      path.join(tmp, `vx-upload-${process.pid}-${i + 1}.tar.zst`),
    )
    for (const f of theirs) await writeFile(f, 'theirs')
    const writeless = new Cache(path.join(workspaceRoot, '.vx', 'spill'), {
      read: false,
      write: false,
    })
    const before = process.env['TMPDIR']
    process.env['TMPDIR'] = tmp
    try {
      const layered = layeredOver(writeless, remote.layer, { onRemoteError: () => {} })
      const outFile = path.join(projectDir, 'dist', 'packed.txt')
      await mkdir(path.dirname(outFile), { recursive: true })
      await writeFile(outFile, 'mine')
      await layered.save({
        hash: 'h-spill',
        projectDir,
        outputFiles: [outFile],
        entry: { taskId: 'pkg#build', command: 'c', durationMs: 1, stdout: '' },
      })
      expect((await readdir(tmp)).length).toBe(theirs.length + 1)
      for (const f of theirs) expect(await readFile(f, 'utf8')).toBe('theirs')
      await layered.drainUploads()
      expect(remote.store.get('h-spill')!.byteLength).toBeGreaterThan(6)
    } finally {
      if (before === undefined) delete process.env['TMPDIR']
      else process.env['TMPDIR'] = before
      writeless.close()
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('get() keeps source local when the pull skipped the remote (no GET issued)', async () => {
    // `doPullFromRemote` also returns true for its local-first skip, which
    // issues NO remote GET. A run sharing this cache dir can ingest the
    // artifact between get()'s local read and that skip's `local.has` —
    // stamping 'remote' there reported a purely-local hit as
    // cache-hit-remote and inflated the remote hit-rate.
    await saveSample(local, 'h-src-race')

    // The first local read misses, later reads see the artifact — exactly
    // what a concurrent run ingesting into the shared cache dir produces.
    let firstRead = true
    const racy = new Proxy(local, {
      get(target, prop, receiver) {
        if (prop === 'get') {
          return async (hash: string, ctx?: unknown) => {
            if (firstRead) {
              firstRead = false
              return null
            }
            return await (target.get as (h: string, c?: unknown) => Promise<unknown>)(hash, ctx)
          }
        }
        return Reflect.get(target, prop, receiver) as unknown
      },
    })
    const layered = layeredOver(racy, remote.layer, { onRemoteError: () => {} })

    const hit = await layered.get('h-src-race', { taskId: 'pkg#build', command: 'echo produced' })
    expect(hit).not.toBeNull()
    expect(hit?.source).toBe('local')
    expect(remote.gets).toBe(0)
  })

  it('has() reports local / remote / null without moving bytes', async () => {
    const layered = makeLayered()
    await saveSample(local, 'h-has-local')
    expect(await layered.has('h-has-local')).toBe('local')

    // Remote-only: seed via a layered save, then wipe local.
    await saveSample(layered, 'h-has-remote')
    await wipeLocal()
    const fresh = makeLayered()
    remote.gets = 0
    remote.heads = 0
    expect(await fresh.has('h-has-remote')).toBe('remote')
    // The probe was an existence HEAD — no GET, and nothing was ingested
    // locally.
    expect(remote.heads).toBe(1)
    expect(remote.gets).toBe(0)
    expect(await local.get('h-has-remote')).toBeNull()

    expect(await fresh.has('h-has-nowhere')).toBe(null)
  })

  it('has() degrades a remote failure to null (never throws)', async () => {
    remote.failAll = true
    const layered = makeLayered()
    expect(await layered.has('h-has-err')).toBe(null)
  })

  it('stats() / prune() delegate to local', async () => {
    const layered = makeLayered()
    runHistory(local).recordRunBundle({
      runs: [
        {
          hash: 'h-rec',
          project: 'pkg',
          task: 'build',
          status: 'success',
          exitCode: 0,
          durationMs: 1,
          startedAt: Date.now(),
          endedAt: Date.now(),
        },
      ],
      invocation: invocation('run-1'),
    })
    const stats = layered.stats()
    expect(stats.runCountLast24h).toBe(1)

    await expect(layered.prune({})).rejects.toThrow(/at least one of/)
  })

  // Item 749: a wire's own message names nothing — "The operation timed
  // out." with no upload, hash or server — and an unreachable server said
  // it once per request. The layer knows the call and the artifact, the
  // plugin knows the server; the line carries all three, once per class.
  describe('what a degraded remote says', () => {
    const ENDPOINT = 'https://cache.example.com/v8/artifacts'

    /** A layer whose every call throws what `fail` returns for it. */
    function failing(
      fail: (call: 'has' | 'hasMany' | 'get' | 'put', hash: string) => Error,
      endpoint?: string,
    ): RemoteCacheLayer {
      return {
        ...(endpoint === undefined ? {} : { endpoint }),
        has: async (h) => {
          throw fail('has', h)
        },
        hasMany: async (hs) => {
          throw fail('hasMany', hs.join(','))
        },
        get: async (h) => {
          throw fail('get', h)
        },
        put: async (h) => {
          throw fail('put', h)
        },
      }
    }

    /** Close the layer (the repeat count is said there) and reopen `local` for afterEach. */
    function closeAndReopen(layered: LayeredCache): void {
      layered.close()
      local = new Cache(cacheDir, undefined, undefined, undefined, undefined, undefined, TAR_STORE)
    }

    it('each call names its operation, its artifact and the endpoint', async () => {
      const errors: Error[] = []
      const causes = {
        has: new Error('HEAD said 500'),
        hasMany: new Error('POST said 502'),
        get: new Error('GET said 503'),
        put: new Error('PUT said 504'),
      }
      const layered = layeredOver(
        local,
        failing((call) => causes[call], ENDPOINT),
        { onRemoteError: (e) => errors.push(e) },
      )
      expect(await layered.has('h1')).toBeNull()
      expect(await layered.remoteHasMany(['h1', 'h2'])).toBeNull()
      expect(await layered.get('h1')).toBeNull()
      await saveSample(layered, 'h-up')
      closeAndReopen(layered)
      expect(errors.map((e) => e.message)).toEqual([
        'probe h1 at https://cache.example.com/v8/artifacts failed: HEAD said 500',
        'probe of 2 artifacts at https://cache.example.com/v8/artifacts failed: POST said 502',
        'download h1 from https://cache.example.com/v8/artifacts failed: GET said 503',
        'upload h-up to https://cache.example.com/v8/artifacts failed: PUT said 504',
      ])
      expect(errors.map((e) => e.cause)).toEqual([
        causes.has,
        causes.hasMany,
        causes.get,
        causes.put,
      ])
    })

    // The footer's `remote N✗ M⇡` counts tasks, and `vx last` names each
    // one's failure (2026-10-15): so a read's failure is the key's too.
    it("each failure lands on its task's key, read and write alike; a batch probe's on none", async () => {
      const layered = layeredOver(
        local,
        failing((call) => new Error(`${call} said 500`)),
        { onRemoteError: () => {} },
      )
      await layered.remoteHasMany(['h1', 'h2'])
      expect(await layered.get('h1')).toBeNull()
      await saveSample(layered, 'h-up')
      await layered.drainUploads()
      expect(local.traffic.inFlight).toBe(0)
      expect([...local.traffic.keys]).toEqual([
        ['h1', { uploading: 0, landed: false, failures: ['download: get said 500'] }],
        ['h-up', { uploading: 0, landed: false, failures: ['upload: put said 500'] }],
      ])
      closeAndReopen(layered)
    })

    // A refused token turned the remote off on one task's download: that
    // task read `remote 1✗`, the other, as refused, `local 1↑`, though both
    // were saved here (2026-11-11). The failure is the run's, said once.
    it("a failure that turned the remote off is the run's, on no task's key", async () => {
      const errors: Error[] = []
      let off = false
      const layered = layeredOver(
        local,
        {
          get off() {
            return off
          },
          has: async () => null,
          get: async () => {
            if (off) return undefined
            off = true
            throw new Error('HTTP 403: the token was refused; remote cache off for this run')
          },
          put: async () => false,
        },
        { onRemoteError: (e) => errors.push(e) },
      )
      expect(await layered.get('h1')).toBeNull()
      expect(await layered.get('h2')).toBeNull()
      expect(errors.map((e) => e.message)).toEqual([
        'download h1 failed: HTTP 403: the token was refused; remote cache off for this run',
      ])
      expect([...local.traffic.keys]).toEqual([])
      closeAndReopen(layered)
    })

    it('an upload is in flight on its key until it lands', async () => {
      let land!: () => void
      const landed = new Promise<void>((resolve) => (land = resolve))
      const layered = layeredOver(local, {
        has: async () => null,
        get: async () => null,
        put: () => landed,
      })
      // saveSample drains, so it settles only once the PUT lands.
      const saving = saveSample(layered, 'h-up')
      while (local.traffic.inFlight === 0) await Bun.sleep(1)
      expect(local.traffic.inFlight).toBe(1)
      expect(local.traffic.keys.get('h-up')).toEqual({ uploading: 1, landed: false, failures: [] })
      land()
      await saving
      expect(local.traffic.inFlight).toBe(0)
      expect(local.traffic.keys.get('h-up')).toEqual({ uploading: 0, landed: true, failures: [] })
      closeAndReopen(layered)
    })

    it('one failure class is said once, and close() counts the requests held back', async () => {
      const errors: Error[] = []
      const layered = layeredOver(
        local,
        failing(() => new Error('Unable to connect'), ENDPOINT),
        { onRemoteError: (e) => errors.push(e) },
      )
      await layered.remoteHasMany(['h1'])
      await layered.get('h1')
      await saveSample(layered, 'h1')
      expect(errors.map((e) => e.message)).toEqual([
        'probe of 1 artifact at https://cache.example.com/v8/artifacts failed: Unable to connect',
      ])
      closeAndReopen(layered)
      expect(errors.map((e) => e.message)).toEqual([
        'probe of 1 artifact at https://cache.example.com/v8/artifacts failed: Unable to connect',
        '2 more requests failed the same way: Unable to connect',
      ])
    })

    it('the artifact in a message and the timing in a coded one do not split a class', async () => {
      // gRPC writes the elapsed time into the message, so a deadline's code
      // is its class; a status line that names the hash is one class across
      // hashes. A different code is a different class (the control).
      const coded = (code: number, message: string): Error =>
        Object.assign(new Error(message), { code })
      const errors: Error[] = []
      const layered = layeredOver(
        local,
        failing((call, hash) => {
          if (call === 'has' && hash === 'h1') return coded(4, '4 DEADLINE_EXCEEDED: after 0.001s')
          if (call === 'has' && hash === 'h2') return coded(4, '4 DEADLINE_EXCEEDED: after 0.702s')
          if (call === 'has') return coded(14, '14 UNAVAILABLE: no connection')
          return new Error(`HTTP 500 for ${hash}`)
        }),
        { onRemoteError: (e) => errors.push(e) },
      )
      for (const h of ['h1', 'h2', 'h3']) await layered.has(h)
      for (const h of ['h4', 'h5']) await layered.get(h)
      closeAndReopen(layered)
      expect(errors.map((e) => e.message)).toEqual([
        'probe h1 failed: 4 DEADLINE_EXCEEDED: after 0.001s',
        'probe h3 failed: 14 UNAVAILABLE: no connection',
        'download h4 failed: HTTP 500 for h4',
        '1 more request failed the same way: 4 DEADLINE_EXCEEDED: after 0.001s',
        '1 more request failed the same way: HTTP 500 for <hash>',
      ])
    })

    it('a body of null is named, a thrown string is its own message, and an empty endpoint is none', async () => {
      const errors: Error[] = []
      const layered = layeredOver(
        local,
        {
          endpoint: '',
          has: async () => {
            throw 'boom'
          },
          get: async () => ({ body: null }) as never,
          put: async () => {},
        },
        { onRemoteError: (e) => errors.push(e) },
      )
      await layered.has('h1')
      await layered.get('h2')
      expect(errors.map((e) => e.message)).toEqual([
        'probe h1 failed: boom',
        'download h2 failed: remote cache layer returned an invalid result: get() resolved body is null (expected { body: Blob | Response, durationMs } or null) — a plugin bug, degraded to a miss',
      ])
    })

    it('with no reporter, the line goes to stderr', async () => {
      const writes: string[] = []
      const spy = spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        writes.push(String(chunk))
        return true
      })
      try {
        await layeredOver(
          local,
          failing(() => new Error('down'), ENDPOINT),
        ).has('h1')
      } finally {
        spy.mockRestore()
      }
      expect(writes).toEqual([`[vx] remote cache: probe h1 at ${ENDPOINT} failed: down\n`])
    })

    it('the endpoint is printed without its credentials, query or fragment', async () => {
      const said = async (endpoint: string): Promise<string[]> => {
        const errors: Error[] = []
        const layered = layeredOver(
          local,
          failing(() => new Error('down'), endpoint),
          { onRemoteError: (e) => errors.push(e) },
        )
        await layered.has('h1')
        return errors.map((e) => e.message)
      }
      expect(await said('https://user:secret@cache.example.com/v1/cache?token=t0k#frag')).toEqual([
        'probe h1 at https://cache.example.com/v1/cache failed: down',
      ])
      // A query alone is stripped too: a token rides there without userinfo.
      expect(await said('https://cache.example.com/v1/cache?token=t0k')).toEqual([
        'probe h1 at https://cache.example.com/v1/cache failed: down',
      ])
      // A password with `/` unescaped is no URL: it printed whole (2026-11-30).
      expect(await said('https://user:pa/ss@cache.example.com/v8/artifacts')).toEqual([
        'probe h1 at https://***@cache.example.com/v8/artifacts failed: down',
      ])
      // A digit password before a `/` parses, read as a port and a path.
      expect(await said('https://user:123/ss@cache.example.com/v8/artifacts?t=1')).toEqual([
        'probe h1 at https://***@cache.example.com/v8/artifacts failed: down',
      ])
      expect(await said('https://user:123/a/b@cache.example.com/v8')).toEqual([
        'probe h1 at https://***@cache.example.com/v8 failed: down',
      ])
      // An `@` in a real path is no password: the host is kept.
      expect(await said('https://cache.example.com/npm/@scope/v8')).toEqual([
        'probe h1 at https://cache.example.com/npm/@scope/v8 failed: down',
      ])
      // Controls: a clean URL and a gRPC `host:port` print as given, and a
      // name no URL parser reads prints as given, never throws.
      expect(await said('cache.internal')).toEqual(['probe h1 at cache.internal failed: down'])
      expect(await said('https://cache.example.com/v1/cache')).toEqual([
        'probe h1 at https://cache.example.com/v1/cache failed: down',
      ])
      expect(await said('grpc.example.com:443')).toEqual([
        'probe h1 at grpc.example.com:443 failed: down',
      ])
      // A bare origin has nothing to strip, so it is not re-serialised
      // (which would add a trailing slash).
      expect(await said('https://cache.example.com')).toEqual([
        'probe h1 at https://cache.example.com failed: down',
      ])
    })
  })
})
