// The `executor` capability: run ONE task's command on a REAPI worker.
//
// The shape core hands over (`ExecuteRequest`) is already fully resolved —
// command, cwd, env, declared inputs WITH values, declared output globs — so
// this module's job is purely translation: inputs → Merkle tree, command →
// `Command`, the pair → `Action`, then `Execute` and materialise the outputs.
//
// Placement (which tasks may come here at all) is core's: a persistent task,
// anything depending on one, and `exec.remote: false` never reach an
// executor. This declines the rest of what it cannot honour.

import {
  mkdir,
  writeFile,
  chmod,
  readlink,
  realpath,
  rm,
  statfs,
  symlink,
  unlink,
} from 'node:fs/promises'
import { constants, existsSync } from 'node:fs'
import path from 'node:path'
import {
  executorFallback,
  isLiteralPattern,
  isUserError,
  missingOutputs,
  normalizeGlob,
  restorableOutput,
  ui,
  UserError,
  withForwardArgs,
} from '@vzn/vx'
import type { ExecuteRequest, ExecuteResult, TaskExecutor, TaskPlacement } from '@vzn/vx'
import {
  buildInputTree,
  decodeDigestBytes,
  decodeTreeWithBytes,
  digestWith,
  encodeAction,
  encodeCommand,
  append,
  concat,
  encodeDirectory,
  lenField,
  mapBounded,
  readVarintAt,
  sha256,
  type Blob,
  type FileGraft,
  type TreeGraft,
} from './merkle.js'
import { execDigestFor } from './cache.js'
import {
  type ActionResult,
  type Digest,
  type FileBlob,
  type Directory,
  isBlobIntegrityError,
  MAX_TIMER_MS,
  type Operation,
  type ReapiClient,
} from './wire.js'

// A default decoder strips a leading U+FEFF, which is part of a path.
const PATH_UTF8 = new TextDecoder('utf-8', { ignoreBOM: true })

/**
 * Split a coarse output directory into the paths its GLOB actually names.
 *
 * REAPI `output_paths` are literal, so a glob with a wildcard in the MIDDLE
 * (`packages/*&#47;node_modules`) has to be requested as its static prefix
 * (`packages`) — and the worker duly returns that whole directory, manifests
 * and all. Grafting THAT into a consumer replaces its entire `packages/`,
 * taking every project's sources with it.
 *
 * The producer is the one place that knows the glob, so it decomposes here,
 * on the way INTO the execution record: one entry per real match, each a Tree
 * of its own. A consumer then grafts `packages/vx/node_modules` and nothing
 * else, and replacement stays exactly what it was — it just lands at the path
 * the user actually declared.
 *
 * The glob's LAST segment matches files and symlinks as well as directories,
 * as the local glob does (`dist/*` saves `dist/index.js`): those become
 * output files and symlinks of the record, or a replay drops them and core
 * saves the short tree under the pure-input key.
 *
 * Nothing reads the submitter's filesystem: the matches come from the tree the
 * worker returned, so the record is a function of the action's own result.
 */
async function decomposeOutputDir(
  client: ReapiClient,
  entry: { path: string; tree_digest: Digest },
  globs: readonly string[],
  warn: (m: string) => void,
  workspaceRoot: string,
): Promise<DecomposedOutputs> {
  const whole: DecomposedOutputs = { directories: [entry], files: [], symlinks: [] }
  // Only globs that COLLAPSED to this entry are interesting; a literal glob
  // already names its own path.
  const wild = globs
    .map(literalHead)
    .filter((h) => h.path === entry.path && h.rest.length > 0)
    .map((h) => h.rest)
  if (wild.length === 0) return whole
  // Only whole-segment wildcards are walked. One glob the walk cannot follow
  // (`*.js`, `**`) keeps the entry whole: splitting for its siblings would
  // record their matches and drop its own.
  if (wild.some((rest) => rest.some((seg) => seg !== '*' && !isLiteralPattern(seg)))) return whole

  const blob = await client.readBlob(entry.tree_digest)
  if (blob === null) {
    warn(`[vx] vx-reapi: could not read the Tree for ${entry.path} — recording it whole`)
    return whole
  }
  // Keyed by the WORKER's own bytes, not by re-encoding our parse of them —
  // see decodeTreeWithBytes. Re-encoding resolved 4 of 649 directories here.
  const tree = decodeTreeWithBytes(blob)
  if (tree.root === undefined) return whole
  const byDigest = new Map<string, Directory>()
  // A split Tree carries the worker's bytes, never vx's re-encoding: a
  // parent names its child by the digest of those bytes, and vx's encoder
  // drops what it does not decode (a Directory's `node_properties`).
  const rawOf = new Map<string, Uint8Array>()
  tree.children.forEach((c, i) => {
    byDigest.set(tree.childDigests[i]!, c)
    rawOf.set(tree.childDigests[i]!, tree.childBytes[i]!)
  })
  // Every match's Tree is written by a replay, and their sum is at most the
  // capture's own expansion. One past the free inodes is refused by the
  // download (materialiseOutputs), so splitting it first is wasted work:
  // recorded whole, a replay refuses it the same.
  const room = await freeEntries(path.join(workspaceRoot, entry.path))
  // A path past PATH_MAX is refused the same, and splitting it walked its
  // depth by recursion.
  const shape = treeShape(tree.root, byDigest)
  const deepest = Buffer.byteLength(path.join(workspaceRoot, entry.path)) + shape.longest
  if (shape.entries > room || deepest >= PATH_MAX || shape.twice !== undefined) return whole

  const out: Array<{ path: string; tree_digest: Digest }> = []
  // A match's Tree by its directory's digest: a subtree named under many
  // names was encoded, held and uploaded once per name, 4000 names over one
  // 4000-directory subtree 65 s and 3.9 GB.
  const encoded = new Map<string, Blob>()
  const files: DecomposedOutputs['files'] = []
  const symlinks: DecomposedOutputs['symlinks'] = []
  const seen = new Set<string>()

  // Every transitive child of `dir`, which is what a Tree message must carry.
  // Each once: a subtree a Tree names under many names was walked per name,
  // 2^depth from a Tree of depth+1 directories.
  const descendants = (dir: Directory, acc: string[] = [], had = new Set<string>()): string[] => {
    for (const d of dir.directories) {
      const child = byDigest.get(d.digest.hash)
      if (child === undefined || had.has(d.digest.hash)) continue
      had.add(d.digest.hash)
      acc.push(d.digest.hash)
      descendants(child, acc, had)
    }
    return acc
  }

  // The whole working directory's capture is `''`: `/name` was recorded
  // under it, and a consumer grafted a directory with an empty name.
  const join = (prefix: string, name: string): string =>
    prefix === '' ? name : `${prefix}/${name}`
  const walk = (
    dir: Directory,
    segments: readonly string[],
    prefix: string,
    hash: string,
  ): void => {
    if (segments.length === 0) {
      if (seen.has(prefix)) return
      seen.add(prefix)
      let blob = encoded.get(hash)
      if (blob === undefined) {
        const data = concat([
          lenField(1, rawOf.get(hash) ?? encodeDirectory(dir)),
          ...descendants(dir).map((d) => lenField(2, rawOf.get(d)!)),
        ])
        blob = { digest: sha256(data), data }
        encoded.set(hash, blob)
      }
      out.push({ path: prefix, tree_digest: blob.digest })
      return
    }
    const [head, ...rest] = segments
    const matches = (name: string): boolean => head === '*' || name === head
    if (rest.length === 0) {
      for (const f of dir.files) {
        const at = join(prefix, f.name)
        if (!matches(f.name) || seen.has(at)) continue
        seen.add(at)
        files.push({ path: at, digest: f.digest, is_executable: f.is_executable })
      }
      for (const sl of dir.symlinks) {
        const at = join(prefix, sl.name)
        if (!matches(sl.name) || seen.has(at)) continue
        seen.add(at)
        symlinks.push({ path: at, target: sl.target })
      }
    }
    for (const d of dir.directories) {
      if (!matches(d.name)) continue
      const child = byDigest.get(d.digest.hash)
      if (child === undefined) continue
      walk(child, rest, join(prefix, d.name), d.digest.hash)
    }
  }

  for (const rest of wild) walk(tree.root, rest, entry.path, entry.tree_digest.hash)
  if (out.length + files.length + symlinks.length === 0) return whole

  // Upload the Tree blobs the new entries point at: one probe for all, the
  // small ones batched, one past the batch limit streamed. One probe and write
  // per entry cost 100 packages 3.4 s through 15 ms each way. A failed probe or
  // batch still uploads: each blob is written.
  const blobs = [...encoded.values()]
  await client.uploadBlobs(blobs).catch(async (err: unknown) => {
    warn(
      `[vx] vx-reapi: uploading ${entry.path}'s Tree blobs together failed (${errText(err)}) — writing each`,
    )
    for (const b of blobs) await client.writeBlob(b.digest, b.data)
  })
  return {
    directories: out,
    files,
    symlinks,
  }
}

interface DecomposedOutputs {
  directories: Array<{ path: string; tree_digest: Digest }>
  files: Array<{ path: string; digest: Digest; is_executable: boolean }>
  symlinks: Array<{ path: string; target: string }>
}

/** `ExecuteRequest.inputs` past the executor's own undefined guard. Derived
 *  rather than imported: the façade does not export `TaskInputs`, and widening
 *  it for one alias is the speculative widening the project rejects. */
type DescribedInputs = NonNullable<ExecuteRequest['inputs']>

/** `google.rpc.Code.FAILED_PRECONDITION`: the action's inputs are not all in the CAS. */
const FAILED_PRECONDITION = 9

/** Message text from an unknown throw, for a warning line. */
function errText(err: unknown): string {
  return err instanceof Error ? err.message.split('\n')[0]! : String(err)
}

interface DecodedExecuteResponse {
  result?: ActionResult
  message?: string
  cachedResult?: boolean
  status?: RpcStatus
  /** name → log blob; fetched and surfaced when the action FAILS. */
  serverLogs: Array<{ name: string; digest: Digest; humanReadable: boolean }>
}

/** REAPI's ExecuteResponse arrives packed in an Any; hand-decoded (proto-loader
 *  exposes no decoder for an arbitrary packed type). */
function decodeExecuteResponse(op: Operation): DecodedExecuteResponse {
  const value = op.response?.value
  if (value === undefined || value.length === 0) return { serverLogs: [] }
  return decodeExecuteResponseBytes(value)
}

/**
 * `ExecuteResponse { result = 1, cached_result = 2, status = 3,
 *                    server_logs = 4 (map<string, LogFile>), message = 5 }`
 */
export function decodeExecuteResponseBytes(buf: Uint8Array): DecodedExecuteResponse {
  const out: DecodedExecuteResponse = { serverLogs: [] }
  let i = 0
  while (i < buf.length) {
    const [key, k] = readVarintAt(buf, i)
    i = k
    const field = key >>> 3
    const wire = key & 7
    if (wire === 2) {
      const [len, l] = readVarintAt(buf, i)
      i = l
      const slice = buf.subarray(i, i + len)
      i += len
      if (field === 1) out.result = decodeActionResult(slice)
      else if (field === 3) out.status = decodeRpcStatus(slice)
      else if (field === 4) {
        const entry = decodeLogEntry(slice)
        if (entry !== undefined) out.serverLogs.push(entry)
      } else if (field === 5) out.message = new TextDecoder().decode(slice)
    } else if (wire === 0) {
      const [v, n] = readVarintAt(buf, i)
      i = n
      if (field === 2) out.cachedResult = v === 1
    } else if (wire === 5) i += 4
    else if (wire === 1) i += 8
    else break
  }
  return out
}

interface RpcStatus {
  code: number
  message: string
  /** Hashes a `PreconditionFailure` detail names MISSING. */
  missing: string[]
}

/** `google.rpc.Status { code = 1, message = 2, details = 3 (repeated Any) }` */
function decodeRpcStatus(buf: Uint8Array): RpcStatus {
  const st: RpcStatus = { code: 0, message: '', missing: [] }
  let i = 0
  while (i < buf.length) {
    const [key, k] = readVarintAt(buf, i)
    i = k
    const field = key >>> 3
    const wire = key & 7
    if (wire === 0) {
      const [v, n] = readVarintAt(buf, i)
      i = n
      if (field === 1) st.code = v
    } else if (wire === 2) {
      const [len, l] = readVarintAt(buf, i)
      i = l
      const slice = buf.subarray(i, i + len)
      if (field === 2) st.message = new TextDecoder().decode(slice)
      else if (field === 3) append(st.missing, decodeMissing(slice))
      i += len
    } else break
  }
  return st
}

/** Length-delimited fields of a message, as `[field, bytes]`; other wire types skipped. */
function* bytesFields(buf: Uint8Array): Generator<[number, Uint8Array]> {
  let i = 0
  while (i < buf.length) {
    const [key, k] = readVarintAt(buf, i)
    i = k
    const wire = key & 7
    if (wire === 0) i = readVarintAt(buf, i)[1]
    else if (wire === 2) {
      const [len, l] = readVarintAt(buf, i)
      yield [key >>> 3, buf.subarray(l, l + len)]
      i = l + len
    } else if (wire === 5) i += 4
    else if (wire === 1) i += 8
    else return
  }
}

/**
 * A detail `Any { type_url = 1, value = 2 }` holding
 * `PreconditionFailure { violations = 1 (Violation { type = 1, subject = 2 }) }`:
 * the hash of each MISSING `blobs/{hash}/{size}` subject.
 */
function decodeMissing(any: Uint8Array): string[] {
  const text = new TextDecoder()
  let typeUrl = ''
  let value: Uint8Array | undefined
  for (const [f, b] of bytesFields(any)) {
    if (f === 1) typeUrl = text.decode(b)
    else if (f === 2) value = b
  }
  if (!typeUrl.endsWith('/google.rpc.PreconditionFailure') || value === undefined) return []
  const hashes: string[] = []
  for (const [f, violation] of bytesFields(value)) {
    if (f !== 1) continue
    let type = ''
    let subject = ''
    for (const [vf, b] of bytesFields(violation)) {
      if (vf === 1) type = text.decode(b)
      else if (vf === 2) subject = text.decode(b)
    }
    const [kind, hash] = subject.split('/')
    if (type === 'MISSING' && kind === 'blobs' && hash !== undefined && hash !== '')
      hashes.push(hash)
  }
  return hashes
}

/** One `server_logs` map entry: `{ key = 1 (string), value = 2 (LogFile{digest=1, human_readable=2}) }` */
function decodeLogEntry(
  buf: Uint8Array,
): { name: string; digest: Digest; humanReadable: boolean } | undefined {
  let name = ''
  let digest: Digest | undefined
  let humanReadable = false
  let i = 0
  while (i < buf.length) {
    const [key, k] = readVarintAt(buf, i)
    i = k
    if ((key & 7) !== 2) break
    const [len, l] = readVarintAt(buf, i)
    i = l
    const slice = buf.subarray(i, i + len)
    i += len
    if (key >>> 3 === 1) name = new TextDecoder().decode(slice)
    else if (key >>> 3 === 2) {
      let j = 0
      while (j < slice.length) {
        const [k2, j2] = readVarintAt(slice, j)
        j = j2
        if ((k2 & 7) === 2) {
          const [len2, j3] = readVarintAt(slice, j)
          j = j3
          if (k2 >>> 3 === 1) digest = decodeDigestBytes(slice.subarray(j, j + len2))
          j += len2
        } else if ((k2 & 7) === 0) {
          const [v, j3] = readVarintAt(slice, j)
          j = j3
          if (k2 >>> 3 === 2) humanReadable = v === 1
        } else break
      }
    }
  }
  return digest === undefined ? undefined : { name, digest, humanReadable }
}

function decodeActionResult(buf: Uint8Array): ActionResult {
  const res: ActionResult = {}
  const legacyLinks: { path: string; target: string }[] = []
  let i = 0
  while (i < buf.length) {
    const [key, k] = readVarintAt(buf, i)
    i = k
    const field = key >>> 3
    const wire = key & 7
    if (wire === 0) {
      const [v, n] = readVarintAt(buf, i)
      i = n
      if (field === 4) res.exit_code = v | 0
    } else if (wire === 2) {
      const [len, l] = readVarintAt(buf, i)
      i = l
      const slice = buf.subarray(i, i + len)
      i += len
      // Field numbers TRANSCRIBED FROM THE PROTO, not from memory — the
      // first version of this decoder guessed them and read output_files
      // (2) as output_directories, stdout_raw (5) as a digest, and so on:
      // a decoder that parses garbage without ever erroring.
      if (field === 2) (res.output_files ??= []).push(decodeOutputFile(slice))
      else if (field === 3) (res.output_directories ??= []).push(decodeOutputDirectory(slice))
      else if (field === 5) res.stdout_raw = slice
      else if (field === 6) res.stdout_digest = decodeDigestBytes(slice)
      else if (field === 7) res.stderr_raw = slice
      else if (field === 8) res.stderr_digest = decodeDigestBytes(slice)
      else if (field === 9) res.execution_metadata = decodeExecutedActionMetadata(slice)
      else if (field === 12) (res.output_symlinks ??= []).push(decodeOutputSymlink(slice))
      // output_file_symlinks (10) and output_directory_symlinks (11): all a
      // v2.0 server sends, and a v2.1 server repeats them beside field 12.
      else if (field === 10 || field === 11) legacyLinks.push(decodeOutputSymlink(slice))
    } else if (wire === 5) i += 4
    else if (wire === 1) i += 8
    else break
  }
  if (res.output_symlinks === undefined && legacyLinks.length > 0) res.output_symlinks = legacyLinks
  return res
}

/** `OutputFile { path = 1, digest = 2, is_executable = 4, contents = 5 }` —
 *  `contents` is populated when the request named the file in
 *  `inline_output_files`, sparing a CAS fetch. */
function decodeOutputFile(buf: Uint8Array): {
  path: string
  digest: Digest
  is_executable?: boolean
  contents?: Uint8Array
} {
  const out: { path: string; digest: Digest; is_executable: boolean; contents?: Uint8Array } = {
    path: '',
    digest: { hash: '', size_bytes: 0 },
    is_executable: false,
  }
  let i = 0
  while (i < buf.length) {
    const [key, k] = readVarintAt(buf, i)
    i = k
    const field = key >>> 3
    const wire = key & 7
    if (wire === 2) {
      const [len, l] = readVarintAt(buf, i)
      i = l
      const slice = buf.subarray(i, i + len)
      i += len
      if (field === 1) out.path = PATH_UTF8.decode(slice)
      else if (field === 2) out.digest = decodeDigestBytes(slice)
      else if (field === 5 && len > 0) out.contents = slice
    } else if (wire === 0) {
      const [v, n] = readVarintAt(buf, i)
      i = n
      if (field === 4) out.is_executable = v === 1
    } else break
  }
  return out
}

/** `OutputSymlink { path = 1, target = 2 }` */
function decodeOutputSymlink(buf: Uint8Array): { path: string; target: string } {
  const out = { path: '', target: '' }
  let i = 0
  while (i < buf.length) {
    const [key, k] = readVarintAt(buf, i)
    i = k
    if ((key & 7) !== 2) break
    const [len, l] = readVarintAt(buf, i)
    i = l
    const slice = buf.subarray(i, i + len)
    i += len
    if (key >>> 3 === 1) out.path = PATH_UTF8.decode(slice)
    else if (key >>> 3 === 2) out.target = PATH_UTF8.decode(slice)
  }
  return out
}

/**
 * `ExecutedActionMetadata { worker = 1, queued_timestamp = 2,
 *   worker_start = 3, worker_completed = 4, input_fetch_start = 5,
 *   input_fetch_completed = 6, execution_start = 7, execution_completed = 8 }`
 * Timestamps decode to epoch seconds — enough for phase attribution.
 */
function decodeExecutedActionMetadata(
  buf: Uint8Array,
): NonNullable<ActionResult['execution_metadata']> {
  const meta: NonNullable<ActionResult['execution_metadata']> = {}
  let i = 0
  while (i < buf.length) {
    const [key, k] = readVarintAt(buf, i)
    i = k
    const field = key >>> 3
    const wire = key & 7
    if (wire === 2) {
      const [len, l] = readVarintAt(buf, i)
      i = l
      const slice = buf.subarray(i, i + len)
      i += len
      if (field === 1) meta.worker = new TextDecoder().decode(slice)
      else if (field === 7) meta.execution_start_timestamp = decodeTimestamp(slice)
      else if (field === 8) meta.execution_completed_timestamp = decodeTimestamp(slice)
    } else if (wire === 0) {
      const [, n] = readVarintAt(buf, i)
      i = n
    } else break
  }
  return meta
}

/** `google.protobuf.Timestamp { seconds = 1, nanos = 2 }` */
function decodeTimestamp(buf: Uint8Array): { seconds?: string; nanos?: number } {
  const ts: { seconds?: string; nanos?: number } = {}
  let i = 0
  while (i < buf.length) {
    const [key, k] = readVarintAt(buf, i)
    i = k
    if ((key & 7) !== 0) break
    const [v, n] = readVarintAt(buf, i)
    i = n
    if (key >>> 3 === 1) ts.seconds = String(v)
    else if (key >>> 3 === 2) ts.nanos = v
  }
  return ts
}

/** `OutputDirectory { path = 1, tree_digest = 3, is_topologically_sorted = 4,
 *  root_directory_digest = 5 }` — field 2 is RESERVED,
 *  which is exactly the trap a from-memory decoder falls into. */
function decodeOutputDirectory(buf: Uint8Array): { path: string; tree_digest: Digest } {
  const out = { path: '', tree_digest: { hash: '', size_bytes: 0 } }
  let i = 0
  while (i < buf.length) {
    const [key, k] = readVarintAt(buf, i)
    i = k
    const field = key >>> 3
    const wire = key & 7
    if (wire === 0) {
      const [, n] = readVarintAt(buf, i)
      i = n
      continue
    }
    if (wire !== 2) break
    const [len, l] = readVarintAt(buf, i)
    i = l
    const slice = buf.subarray(i, i + len)
    i += len
    if (field === 1) out.path = PATH_UTF8.decode(slice)
    else if (field === 3) out.tree_digest = decodeDigestBytes(slice)
  }
  return out
}

/**
 * Backstop for an action the server never finishes. Generous on purpose: it
 * exists so a wedged remote cannot hang a run forever, not to police slow
 * builds — a task that knows its own bound should declare `exec.timeout`,
 * which takes precedence.
 */
const DEFAULT_EXECUTE_TIMEOUT_MS = 600_000

export interface ReapiExecutorOptions {
  /**
   * Client-side bound on a single action, measured from the EXECUTING
   * transition (time spent QUEUED behind a busy pool is legitimate and is not
   * counted). Overridden per task by `exec.timeout`. Defaults to 10 minutes.
   */
  executeTimeoutMs?: number
  /**
   * Bound on the time an action waits for a worker: from Execute until the
   * EXECUTING transition. Past it the operation is cancelled and the task is
   * given back to run on this machine, said once. Unset, an action waits for a
   * worker as long as the task's own `exec.timeout` lets it (core's, from the
   * request), and with neither, without bound.
   */
  queueTimeoutMs?: number
  /** REAPI platform properties (`container-image`, `OSFamily`, …). */
  platform?: Record<string, string>
  /** How many tasks this executor runs at once; becomes the scheduler's pool. */
  capacity?: number
  /** `ExecutionPolicy.priority` — lower runs sooner on a contended pool. */
  priority?: number
  /** `Action.salt` — force distinct cache entries without changing the work. */
  salt?: string
  warn?: (message: string) => void
}

/**
 * A task is remote-eligible only if vx can DESCRIBE its inputs — that is the
 * miss path of a cacheable task. A task without `cache: true` ships nothing,
 * so a worker would run it against an empty input root and produce garbage:
 * decline it and let a later executor (the local one) take it.
 */
export function acceptsTask(task: TaskPlacement): boolean {
  return task.cacheable && !task.pinnedLocal
}

export function reapiExecutor(client: ReapiClient, opts: ReapiExecutorOptions = {}): TaskExecutor {
  // A zero or non-number bound stopped every action the moment it began
  // executing, and so did a month's: a timer past MAX_TIMER_MS fires after
  // 1 ms. Core refuses such an exec.timeout, so every bound fits a timer.
  for (const key of ['executeTimeoutMs', 'queueTimeoutMs'] as const) {
    const ms = opts[key]
    if (ms !== undefined && !(typeof ms === 'number' && ms > 0 && ms <= MAX_TIMER_MS)) {
      throw new Error(
        `reapi(): ${key} must be a positive number of ms up to ${MAX_TIMER_MS} (got ${typeof ms === 'number' ? String(ms) : JSON.stringify(ms)})`,
      )
    }
  }
  // No listener is no reason to say nothing.
  const warn = opts.warn ?? ((m: string) => ui.say('warn', m))
  // One Capabilities round trip per executor, not per task — the answer
  // cannot change mid-run, and a 400-task graph would otherwise ask 400 times.
  let capsPromise: ReturnType<ReapiClient['capabilities']> | undefined
  // A failed ask is not kept: one call past its deadline failed every later
  // task of the run with the same error.
  const capabilitiesOnce = (): ReturnType<ReapiClient['capabilities']> =>
    (capsPromise ??= client.capabilities().catch((err: unknown) => {
      capsPromise = undefined
      throw err
    }))
  // The record each execution here wrote, by vx key, for its dependants to
  // graft: a run core will not save writes under a key no later run asks for
  // (as vx-dte's `runKey`), since the key's own would replay as its hit
  // (`unsaved`). Null: deferred outputs no record holds.
  const runNonce = crypto.randomUUID()
  // The record's address folds what shapes the worker and is not in the vx
  // key: under the key alone, an `install` moved to an arm64 image replayed
  // the amd64 worker's binaries. Without either, the address is the key's.
  const shape = [
    ...Object.entries(opts.platform ?? {})
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`),
    ...(opts.salt === undefined ? [] : [`salt=${opts.salt}`]),
  ].join('\0')
  const recordFor = (key: string): Digest => execDigestFor(shape === '' ? key : `${key}\0${shape}`)
  const ranHere = new Map<string, Digest | null>()
  // An upstream's Tree by its digest, read and decoded once a run: every
  // dependant of one install read and re-encoded its whole node_modules.
  const upstreamTrees = new Map<string, Promise<ReturnType<typeof decodeTreeWithBytes> | null>>()
  const upstreamTree = (d: Digest): Promise<ReturnType<typeof decodeTreeWithBytes> | null> => {
    let read = upstreamTrees.get(d.hash)
    if (read === undefined) {
      read = client.readBlob(d).then((b) => (b === null ? null : decodeTreeWithBytes(b)))
      upstreamTrees.set(d.hash, read)
      // quiet: handed to every asker; forgotten, so a later task asks again
      read.then((t) => t === null && upstreamTrees.delete(d.hash), () => upstreamTrees.delete(d.hash))
    }
    return read
  }
  const executor: TaskExecutor = {
    name: 'vx/reapi',
    capabilities: {
      remote: true,
      ...(opts.capacity === undefined ? {} : { capacity: opts.capacity }),
    },
    accepts: acceptsTask,
    async execute(req: ExecuteRequest): Promise<ExecuteResult> {
      const started = Bun.nanoseconds()
      // `inputs` is guaranteed by `accepts` (cacheable ⇒ the miss path
      // describes them); the guard is for a host that bypasses placement.
      // The ONLY plain Error left in this file: a host that routed an
      // undescribed task here violated core's own placement contract, which
      // is a vx bug and should read as one. Everything else that throws is
      // the remote store or the server misbehaving — a UserError (a raw gRPC
      // status is turned into one by `namedRefusal`), so the scheduler
      // prints it plainly instead of "internal error in <task>".
      if (req.inputs === undefined) {
        throw new Error(`${req.taskId} reached the remote executor with no described inputs`)
      }

      // A key that already has an execution record needs no worker at all:
      // the record IS this task's entry, and its outputs are in the CAS.
      // Two shapes reach here. `remote: 'only'` — the repeat-run path for
      // `install`, once per lockfile change, ever. And any DEFERRED
      // producer: deferral writes no local entry, so vx's own probe misses
      // on every later run and the record is what makes the second run
      // cheap. `--force` reaches this through `refresh` and skips it — a
      // private cache that ignores the flag is still a cache.
      if (req.cacheKey !== undefined && req.refresh !== true) {
        // A CACHE READ, and nothing more: the record is a shortcut past the
        // worker, so a transport failure here means "no usable record", never
        // "this task failed". Core's standing rule is that a remote cache
        // error degrades to a MISS, and an executor that instead propagates
        // one turns a degraded server into a red build — observed against a
        // NativeLink that had stopped answering AC hits, where every task
        // died on the deadline rather than simply re-running.
        //
        // Deliberately NOT extended to the UPSTREAM record reads below. Those
        // decide whether a dependency's bytes exist at all, and treating a
        // failure there as "carry on" is how an action runs without its inputs
        // and caches the result. Both streams asked inline: a server that moved
        // them into CAS otherwise costs the replay a Read each.
        const prior = await untilAborted(
          client.getActionResult(recordFor(req.cacheKey), {
            stdout: true,
            stderr: true,
            files: [],
          }),
          req.signal,
        ).catch((err: unknown) => {
          if (req.signal?.aborted === true) throw err
          warn(
            `[vx] vx-reapi: ${req.taskId} could not read its execution record (${errText(err)}) — executing`,
          )
          return null
        })
        // A record of a failed run is no hit: this module records only exit 0,
        // but the action cache is the server's, and a worker or another client
        // may cache a failure. Replayed, it was a success with its outputs saved.
        if (prior !== null && (prior.exit_code ?? 0) === 0) {
          // The stream blobs too: an evicted one fails the replay, and the
          // probe says so before any output is written.
          const streamBlobs = [
            [prior.stdout_raw, prior.stdout_digest] as const,
            [prior.stderr_raw, prior.stderr_digest] as const,
          ].flatMap(([raw, digest]) =>
            (raw?.length ?? 0) === 0 && digest != null && !isEmptyBlob(client, digest)
              ? [digest]
              : [],
          )
          const referenced = [
            ...(prior.output_files ?? []).map((f) => f.digest),
            ...(prior.output_directories ?? []).map((d) => d.tree_digest),
            ...streamBlobs,
          ]
          // AC and CAS evict independently, so a record can outlive its
          // blobs. A gap means it cannot produce the outputs — fall through
          // and execute for real rather than "succeed" with nothing.
          // Same reasoning: if the completeness probe cannot run, the record
          // is unusable, which is a miss. `[]` would mean "nothing missing"
          // and would replay a record whose blobs were never checked.
          const gone =
            referenced.length > 0
              ? await untilAborted(client.findMissingBlobs(referenced), req.signal).catch(
                  (err: unknown) => {
                    if (req.signal?.aborted === true) throw err
                    warn(
                      `[vx] vx-reapi: ${req.taskId} could not check its execution record's blobs (${errText(err)}) — executing`,
                    )
                    return referenced
                  },
                )
              : []
          // The record's paths are WORKSPACE-relative (rebased when it was
          // written), so the anchor is the workspace root, not the cwd.
          // Only the replay in this call stops with the attempt: a deferred
          // one runs later, for a consumer, past this attempt's signal.
          const fromRecord = (created?: string[]): Promise<void> =>
            materialiseOutputs(
              client,
              {
                ...req,
                cwd: req.workspaceRoot,
                projectRel: toPosix(path.relative(req.workspaceRoot, req.cwd)),
                // A blob the probe could not see (one inside a Tree, which
                // `FindMissingBlobs` checks only by the Tree's digest) was
                // replayed as a warning under a whole-tree capture: the task
                // succeeded, a declared output missing, on every run.
                replay: true,
                ...(created === undefined || req.signal === undefined ? {} : { stop: req.signal }),
              },
              prior,
              warn,
              created,
            )
          const deferRecord = req.remoteOnly !== true && req.download === 'deferred'
          // The replay is still the cache read: a Read that fails on its
          // stdout or on any output is a record that cannot be served, and
          // the task executes. Core cleaned the declared outputs once, before
          // this call, and does not again, so a replay that wrote part of the
          // tree takes back what it CREATED — a real run that does not write
          // those paths must not have them saved as its outputs. What it
          // overwrote was on disk before (a whole-tree capture lists the
          // inputs) and stays.
          // An abort takes back the same: core settles the attempt on it and
          // may retry, and a replay still writing landed over the retry.
          const created: string[] = []
          const replay = async (): Promise<[string, string]> => {
            const streams = await Promise.all([
              readStream(client, prior.stdout_raw, prior.stdout_digest, `${req.taskId}'s stdout`),
              readStream(client, prior.stderr_raw, prior.stderr_digest, `${req.taskId}'s stderr`),
            ])
            if (req.remoteOnly !== true && !deferRecord) await fromRecord(created)
            return streams
          }
          const printed =
            gone.length > 0
              ? null
              : await untilAborted(replay(), req.signal).catch(async (err: unknown) => {
                  for (const p of created.reverse()) await rm(p, { recursive: true, force: true })
                  if (req.signal?.aborted === true) throw err
                  warn(
                    `[vx] vx-reapi: ${req.taskId} could not replay its execution record (${errText(err)}) — executing`,
                  )
                  return null
                })
          if (printed !== null) {
            const [priorStdout, priorStderr] = printed
            // Delivered whatever `capture` says, as on the execute path below:
            // a deferred producer saves nothing, so its replay had printed
            // nothing at all. Only once the replay has landed, so a replay that
            // falls through does not print twice.
            if (priorStdout.length > 0) req.onStdout(priorStdout)
            if (priorStderr.length > 0) req.onStderr(priorStderr)
            return {
              exitCode: 0,
              durationMs: Math.round((Bun.nanoseconds() - started) / 1e6),
              stdout: req.capture.stdout === false ? '' : priorStdout,
              stderr: req.capture.stderr === false ? '' : priorStderr,
              violations: [],
              ...(deferRecord
                ? { outputs: { kind: 'deferred' as const, materialize: () => fromRecord() } }
                : req.remoteOnly === true
                  ? {}
                  : unwritten(req)),
            }
          }
        }
      }

      const projectRel = toPosix(path.relative(req.workspaceRoot, req.cwd))
      // REAPI `output_paths` are relative to `working_directory`, so a
      // ROOT-anchored output (`outputs.workspaceFiles`) declared by a
      // NESTED project can only be spelled with `..` — `packages/vx/../..
      // /node_modules`. The spec allows `..` in SYMLINK targets but servers
      // are entitled to refuse it in output paths, and NativeLink does
      // ("Could not convert path contains non-relative component to
      // RelativePath"). So when a task declares one, run the action at the
      // INPUT ROOT and `cd` into the project instead: every output path is
      // then root-relative and no `..` is ever emitted. Tasks with only
      // project-relative outputs keep the narrower working directory.
      // A wildcard in the MIDDLE of a root-anchored output
      // (`packages/*/node_modules`) still collapses to its static prefix
      // here, because REAPI output paths are literal. That used to be
      // dangerous — the whole `packages` directory came back and REPLACED the
      // sources in every consumer's input tree — so the globs were expanded
      // against the submitter's filesystem first. They are not any more:
      // grafts MERGE into the input tree (see buildInputTree), so a broad
      // capture folds in alongside what a consumer declared instead of over
      // it. Expanding was also impure — it made the action digest depend on
      // which directories happened to exist on the machine that submitted it.
      const outReq: ExecuteRequest = req
      const rootAnchored = req.outputs.workspaceFiles.length > 0
      const workingDirectory = rootAnchored ? '' : projectRel
      // The server reports output paths relative to `working_directory`, so
      // in root mode materialisation anchors at the workspace root — the same
      // rebase the record-replay path above already does for its own reason.
      const matReq = rootAnchored ? { ...req, cwd: req.workspaceRoot, projectRel } : req

      // Upstream outputs reach this action's input root one of two ways.
      // PREFERRED: by REFERENCE — the upstream executed remotely and left an
      // execution record (per-file digests, workspace-relative paths) under
      // its vx key, so its bytes flow worker→CAS→worker and never transit
      // this machine. FALLBACK: from local disk (the upstream ran locally, so
      // core restored its outputs here before this task started).
      const fileGrafts: FileGraft[] = []
      const treeGrafts: TreeGraft[] = []
      const symlinkGrafts: { path: string; target: string }[] = []
      const localUpstreamPaths: string[] = []
      // Every upstream at once, and each one's trees at once: a remote-only
      // upstream costs a record read, a probe and a read per tree, and in
      // sequence N upstreams cost N times that.
      const grafts = await untilAborted(
        Promise.all(
          req.inputs.upstream.map(
            async (
              up,
            ): Promise<{
              local?: string[]
              files?: FileGraft[]
              trees?: TreeGraft[]
              symlinks?: { path: string; target: string }[]
            }> => {
              // LOCAL DISK IS TRUTH when the upstream's outputs are materialised
              // here (core restored or produced them before this task started).
              // Grafting from the remote execution record instead can DIVERGE: two
              // machines racing a nondeterministic miss leave the artifact store
              // and the execution record holding results of DIFFERENT executions
              // under one pure-input key, and a worker fed the record would see
              // bytes this machine's own tasks do not. The graft is for outputs
              // that exist nowhere locally — a remote-only upstream.
              // "Materialised here" has to be CHECKED, not assumed. `up.outputs`
              // comes from the local index, which records what an entry contains —
              // not whether those files are on this disk right now. A task whose
              // producer ran remotely and did not bring its outputs home has index
              // rows and no files, and the tree build then dies on `stat` with
              // ENOENT naming a path the user never asked about. When they are
              // genuinely absent, the record graft is the correct source, which is
              // the branch below.
              const present = up.outputs.filter((rel) =>
                existsSync(path.join(req.workspaceRoot, rel)),
              )
              if (present.length > 0) {
                if (present.length !== up.outputs.length) {
                  warn(
                    `[vx] vx-reapi: ${up.taskId} has ${up.outputs.length - present.length} output${up.outputs.length - present.length === 1 ? '' : 's'} recorded ` +
                      `but missing on disk — grafting is not possible for a partial set, using what is here`,
                  )
                }
                return { local: present }
              }
              const known = ranHere.get(up.hash)
              const record =
                known === null ? null : await client.getActionResult(known ?? recordFor(up.hash))
              if (record === null) {
                // An upstream with nothing to bring (no outputs, or one that
                // ran here locally and wrote none) has no record either.
                if (known === undefined && up.outputs.length === 0) return {}
                throw new UserError(
                  `upstream ${up.taskId} outputs are neither on this machine nor in the remote store — re-run it (e.g. --force)`,
                )
              }
              // As the replay above: a record of a failed run is no output
              // set. Grafted, the dependant ran on a failed build's outputs
              // and was cached as a success.
              if ((record.exit_code ?? 0) !== 0) {
                throw new UserError(
                  `upstream ${up.taskId} outputs are in the remote store only as a failed run (exit ${record.exit_code}) — re-run it (e.g. --force)`,
                )
              }
              // A record can OUTLIVE its blobs: the AC and the CAS evict on
              // independent schedules. On THIS branch nothing is local (that is
              // why we are grafting), so an evicted blob has no local path to
              // demote to — the declared upstream's outputs exist NOWHERE. An
              // action shipped without them is not a degraded build, it is a
              // different one: a command that tolerates the absence exits 0, and
              // vx caches that result under a key asserting those inputs were
              // present. Which upstream bytes a command reads is unknowable —
              // that is what `dependsOn` declares — so refuse, exactly as core's
              // own materialisation path does. Verified in one round trip.
              const referenced = [
                ...(record.output_files ?? []).map((f) => f.digest),
                ...(record.output_directories ?? []).map((d) => d.tree_digest),
              ]
              const gone = await client.findMissingBlobs(referenced)
              if (gone.length > 0) {
                throw new UserError(
                  `upstream ${up.taskId} outputs evicted from the remote store (${gone.length} blob${gone.length === 1 ? '' : 's'}) and never materialised locally — re-run it (e.g. --force)`,
                )
              }
              const files = (record.output_files ?? []).map((f) => ({
                path: f.path, // recorded workspace-relative — see the record write below
                digest: f.digest,
                isExecutable: f.is_executable === true,
              }))
              // A record's symlinks are outputs too (a worker's own, and a
              // glob's last-segment matches); without them the
              // action ran without an input it declared, and its result was
              // cached.
              const symlinks = (record.output_symlinks ?? []).map((sl) => ({
                path: sl.path,
                target: sl.target,
              }))
              const trees = await Promise.all(
                (record.output_directories ?? []).map(async (d): Promise<TreeGraft | null> => {
                  const decodedTree = await upstreamTree(d.tree_digest)
                  if (decodedTree === null) {
                    // Raced an eviction between the completeness check and this
                    // read; on this branch no local copy exists, so the loss is
                    // real and silently dropping the graft is the same wrong-result
                    // hazard as an evicted file.
                    throw new UserError(
                      `upstream ${up.taskId} tree ${d.tree_digest.hash.slice(0, 12)} evicted from CAS — re-run it (e.g. --force)`,
                    )
                  }
                  if (decodedTree.root === undefined) return null
                  return {
                    path: d.path,
                    root: decodedTree.root,
                    children: decodedTree.children,
                    childDigests: decodedTree.childDigests,
                  }
                }),
              )
              return { files, symlinks, trees: trees.filter((t) => t !== null) }
            },
          ),
        ),
        req.signal,
      )
      for (const g of grafts) {
        append(localUpstreamPaths, g.local ?? [])
        append(fileGrafts, g.files ?? [])
        append(treeGrafts, g.trees ?? [])
        append(symlinkGrafts, g.symlinks ?? [])
      }

      const expected = new Map(req.inputs.files.map((f) => [f.path, f.digest]))
      const inputPaths = [...expected.keys(), ...localUpstreamPaths]
      const tree = await buildInputTree({
        expected,
        workspaceRoot: req.workspaceRoot,
        paths: inputPaths,
        // The working directory must exist in the input root (REAPI
        // requirement) even for a task with no file inputs at all. The
        // PROJECT dir is ensured too, and separately: in root-anchored mode
        // the action's working directory is the input root and the command
        // `cd`s into the project instead, so a task whose declared inputs
        // all live outside its own directory would otherwise `cd` into a
        // directory the tree never created. Outside root mode the two are
        // the same path and ensureDirs dedupes.
        ensureDirs: [workingDirectory, projectRel],
        fileGrafts,
        treeGrafts,
        symlinkGrafts,
      })
      // The tree is read after the key was taken. Bytes that moved in between
      // (an edit mid-run, `vx watch`) run as this action but must not be
      // recorded under the key: restored to the keyed state, the next run
      // anywhere replayed the edited outputs.
      if (tree.moved.length > 0) {
        warn(
          `[vx] vx-reapi: ${req.taskId}: \`${tree.moved[0]}\` changed after its key was taken — the execution is not recorded under it`,
        )
      }
      for (const shadowedPath of tree.shadowed) {
        warn(
          `[vx] vx-reapi: ${req.taskId} declares input files under ${shadowedPath}, which an upstream graft replaces — those files are NOT in the input tree`,
        )
      }

      const platformProps = Object.entries(opts.platform ?? {}).map(([name, value]) => ({
        name,
        value,
      }))
      const outputs = outputPathSets(outReq, workingDirectory, projectRel)
      const command = {
        // `sh -c` matches vx's contract exactly: shell IS the API, so the
        // worker must interpret the string the same way the local executor's
        // spawn does.
        arguments: ['/bin/sh', '-c', fullCommand(req, rootAnchored ? projectRel : '', projectRel)],
        environmentVariables: commandEnvironment(req.inputs, req.envDefine, req.env),
        outputPaths: outputs.outputPaths,
        // Both generations of the field are set: a v2.1+ server reads
        // output_paths and ignores the legacy pair; a v2.0 server does the
        // inverse. One Command works against either.
        legacyOutputFiles: outputs.legacyFiles,
        legacyOutputDirectories: outputs.legacyDirectories,
        workingDirectory,
        platform: platformProps,
      }
      const commandBytes = encodeCommand(command)
      const commandDigest = sha256(commandBytes)
      const actionBytes = encodeAction({
        commandDigest,
        inputRootDigest: tree.root,
        ...(req.timeoutMs === undefined ? {} : { timeoutSeconds: Math.ceil(req.timeoutMs / 1000) }),
        // v2.2 moved platform onto Action; Command still carries it for older
        // servers, so both are set and they must agree.
        ...(platformProps.length === 0 ? {} : { platform: platformProps }),
        ...(opts.salt === undefined ? {} : { salt: new TextEncoder().encode(opts.salt) }),
      })
      const actionDigest = sha256(actionBytes)

      // The action id lets a server group this action's CAS/AC traffic in its
      // UI; named before the upload, which is most of that traffic.
      client.nameAction(actionDigest.hash)
      const caps = await untilAborted(capabilitiesOnce(), req.signal)
      const upload: (Blob | FileBlob)[] = [
        ...tree.blobs,
        { digest: commandDigest, data: commandBytes },
        { digest: actionDigest, data: actionBytes },
      ]
      await untilAborted(client.uploadBlobs(upload, caps.maxBatchBytes), req.signal)

      // `exec.timeout` rides the Action so the SERVER can enforce it, but a
      // server that ignores it — or has stopped making progress at all —
      // leaves the client waiting forever, and the operation stream is no
      // help: a stalled NativeLink kept sending EXECUTING heartbeats for
      // eighteen minutes while its worker sat blocked, so neither a total
      // deadline nor an inactivity one would have fired. The task's own
      // declared timeout is the honest bound, and enforcing it here makes it
      // mean the same thing wherever the task runs.
      //
      // Clocked from the EXECUTING transition, not from submission: time
      // spent QUEUED behind a busy pool is legitimate and unbounded, which is
      // why `execute` carries no deadline of its own.
      const stallAfter = req.timeoutMs ?? opts.executeTimeoutMs ?? DEFAULT_EXECUTE_TIMEOUT_MS
      const stall = new AbortController()
      let stallTimer: ReturnType<typeof setTimeout> | undefined
      // Waiting for a worker, bounded only when `queueTimeoutMs` says so.
      const queued = new AbortController()
      let operation = ''
      const queueTimer =
        opts.queueTimeoutMs === undefined
          ? undefined
          : setTimeout(() => queued.abort(), opts.queueTimeoutMs)
      const armStall = (): void => {
        clearTimeout(queueTimer)
        if (stallTimer !== undefined) return
        stallTimer = setTimeout(() => stall.abort(), stallAfter)
      }
      // The run's stop (Ctrl-C, an embedder's abort) cancels the operation
      // stream as the stall does; unheard, vx waited on the remote for as
      // long as the action ran.
      const stop = AbortSignal.any([
        stall.signal,
        queued.signal,
        ...(req.signal === undefined ? [] : [req.signal]),
      ])
      // A cancel the server refused leaves the action running on its worker.
      const cancelFailed = (err: unknown): void =>
        warn(
          `[vx] vx-reapi: cancelling ${req.taskId}'s operation failed (${errText(err)}) — it may still run on its worker`,
        )
      let op: Operation
      try {
        for (let reuploaded = false; ; reuploaded = true) {
          if (req.signal?.aborted === true) throw new Error('aborted before Execute')
          let refused = false
          op = await client
            .execute(
              actionDigest,
              {
                ...(opts.priority === undefined ? {} : { priority: opts.priority }),
                onOperation: (name) => {
                  operation = name
                },
                // Stage transitions are consumed, not printed: they arrive many
                // times per action and said nothing a reader could act on.
                onStage: (stage) => {
                  if (stage.toUpperCase() === 'EXECUTING') armStall()
                },
              },
              stop,
            )
            .catch((err: { code?: unknown }) => {
              // A server that finds the gap before it makes the operation
              // refuses the call itself, not the ExecuteResponse.
              if (reuploaded || err.code !== FAILED_PRECONDITION) throw err
              refused = true
              return { name: '', done: true }
            })
          // FAILED_PRECONDITION: inputs the server lacks, evicted since
          // FindMissingBlobs answered (or it answered wrong). The spec's
          // remedy is to upload them and execute again; once, so a server
          // that keeps refusing still fails the task. Without the named
          // violations every input is sent, past FindMissingBlobs.
          const status =
            refused || op.error !== undefined ? undefined : decodeExecuteResponse(op).status
          if (reuploaded || (!refused && status?.code !== FAILED_PRECONDITION)) break
          operation = ''
          const named = new Set(status?.missing)
          const again = upload.filter((b) => named.has(b.digest.hash))
          await untilAborted(
            client.uploadBlobs(again.length > 0 ? again : upload, caps.maxBatchBytes, true),
            stop,
          )
        }
      } catch (err) {
        if (req.signal?.aborted === true) {
          // Core aborts on the run's stop and on `exec.timeout`. A refusal
          // read as a plain failure (exit 1, no key, not timed out), and the
          // closed stream left the action running on its worker. The action
          // is cancelled and the task ends as a killed local one does: 143,
          // which core reports timed out when its timer fired.
          if (operation !== '') await client.cancelOperation(operation).catch(cancelFailed)
          return killed(started)
        }
        if (queued.signal.aborted) {
          // Best effort: a server without the service, or one that has lost
          // the operation, still has the task given back.
          if (operation !== '') await client.cancelOperation(operation).catch(cancelFailed)
          throw executorFallback(
            `no worker started the action within queueTimeoutMs (${opts.queueTimeoutMs}ms); its operation was cancelled`,
          )
        }
        if (stall.signal.aborted) {
          // Closing the stream alone left the action on its worker.
          if (operation !== '') await client.cancelOperation(operation).catch(cancelFailed)
          throw new UserError(
            `${req.taskId} was still executing ${stallAfter}ms after the worker ` +
              `started it and the server never reported a result — giving up on the remote ` +
              `operation. Raise exec.timeout (or the plugin's executeTimeoutMs) if the task ` +
              `is legitimately this slow; otherwise the remote is not making progress.`,
          )
        }
        // The client gave up on the stream (its re-attach budget spent);
        // the action it named still runs on its worker unless cancelled.
        if (operation !== '') await client.cancelOperation(operation).catch(cancelFailed)
        throw err
      } finally {
        clearTimeout(queueTimer)
        if (stallTimer !== undefined) clearTimeout(stallTimer)
      }
      if (op.error !== undefined && (op.error.code ?? 0) !== 0) {
        throw new UserError(
          `execution failed for ${req.taskId}: ${op.error.message ?? `code ${op.error.code}`}`,
        )
      }
      const decoded = decodeExecuteResponse(op)
      const { result } = decoded
      // A non-OK ExecuteResponse.status means the EXECUTION failed (not the
      // command): surface the server's message and its logs, which are the
      // only diagnostics that exist for a worker-side failure.
      if (decoded.status !== undefined && decoded.status.code !== 0) {
        // A worker past its timeout answers DEADLINE_EXCEEDED with the partial
        // result, as the spec suggests: what the command printed is delivered
        // before the refusal, best effort.
        if (result !== undefined) {
          const unread = (stream: string) => (e: unknown) => {
            warn(`[vx] vx-reapi: ${req.taskId}'s ${stream} could not be read (${errText(e)})`)
            return ''
          }
          const [out, err] = await Promise.all([
            readStream(client, result.stdout_raw, result.stdout_digest, 'stdout').catch(
              unread('stdout'),
            ),
            readStream(client, result.stderr_raw, result.stderr_digest, 'stderr').catch(
              unread('stderr'),
            ),
          ])
          if (out.length > 0) req.onStdout(out)
          if (err.length > 0) req.onStderr(err)
        }
        const logs = await fetchServerLogs(client, decoded.serverLogs, warn)
        throw new UserError(
          `${req.taskId} execution failed: ${decoded.status.message || `code ${decoded.status.code}`}` +
            (decoded.message === undefined ? '' : ` — ${decoded.message}`) +
            logs,
        )
      }
      if (result === undefined) {
        throw new UserError(
          `${req.taskId} returned no ActionResult${decoded.message === undefined ? '' : `: ${decoded.message}`}`,
        )
      }
      // The worker id is REPORTED, not logged: it rides `ExecuteResult.where`
      // into telemetry, where a consumer can attribute a task to a machine.
      // A line per task said the same thing to everyone, every run.
      const worker = result.execution_metadata?.worker

      // A remote-only task's outputs stay remote — materialising node_modules
      // onto the submitter's disk is precisely what `remote: 'only'` forbids.
      // `--cache-download=none` defers the same transfer WITHOUT making it
      // permanent: the bytes stay in the CAS and core gets a closure to pull
      // them if a locally-placed consumer turns out to need them. Started
      // before the logs are read, not after: a server that keeps stdout in CAS
      // cost every execution that Read before the first output byte.
      const deferred = req.remoteOnly !== true && req.download === 'deferred'
      const materialised =
        req.remoteOnly !== true && !deferred
          ? materialiseOutputs(
              client,
              req.signal === undefined ? matReq : { ...matReq, stop: req.signal },
              result,
              warn,
            )
          : Promise.resolve()
      // A stream the server names and the CAS does not hold fails the task:
      // read as '', it succeeded printing nothing and was recorded so.
      const logs = Promise.all([
        readStream(client, result.stdout_raw, result.stdout_digest, `${req.taskId}'s stdout`),
        readStream(client, result.stderr_raw, result.stderr_digest, `${req.taskId}'s stderr`),
      ])
      // Settled below with the outputs; a log that cannot be read still
      // fails the task, after the outputs have landed or failed.
      // quiet: settled below, where its error fails the task
      logs.catch(() => undefined)
      // quiet: settled below, where its error fails the task
      materialised.catch(() => undefined)
      const [stdout, stderr] = await logs.catch(async (err: unknown) => {
        await materialised.catch(() => undefined)
        throw unfetched(err)
      })
      // DELIVERY is unconditional; `capture` governs RETENTION only. Core
      // sets `capture: { stdout: willWrite, stderr: false }` meaning "do not
      // keep a copy in memory" — the local executor still streams both to the
      // logger chunk-by-chunk regardless. Gating delivery on it here meant a
      // failing REMOTE task printed an EMPTY frame, because a remote task has
      // no live stream and this callback is the only path its output has.
      // `bun install` reporting on stderr was invisible.
      if (stdout.length > 0) req.onStdout(stdout)
      if (stderr.length > 0) req.onStderr(stderr)

      // Record the execution under the task's vx key, output paths rewritten
      // WORKSPACE-relative (the raw result's are working-directory-relative) so
      // a dependent in ANY project can graft them at the right place. Written
      // for every successful remote execution, not just remote-only tasks: it
      // is what lets a 50-task chain flow worker→CAS→worker. The record is
      // written while the outputs come down: the two share nothing, and in turn
      // the record's round trips (a stdout blob, Tree reads, the update) all
      // sat before the first output byte. A run core will not save (`unsaved`)
      // records under this run's own key instead: under the task's it would
      // replay as that key's hit (executor.ts contract), and with none a
      // deferred one's dependants had nothing to graft.
      const hasOutputs =
        (result.output_files ?? []).length +
          (result.output_directories ?? []).length +
          (result.output_symlinks ?? []).length >
        0
      if (req.cacheKey !== undefined && deferred && hasOutputs && (result.exit_code ?? 0) === 0) {
        ranHere.set(req.cacheKey, null)
      }
      const recording: Promise<void> =
        req.cacheKey !== undefined && (result.exit_code ?? 0) === 0 && tree.moved.length === 0
          ? (async (cacheKey: string): Promise<void> => {
              const recordKey =
                req.unsaved === true ? recordFor(`${cacheKey}\0${runNonce}`) : recordFor(cacheKey)
              // A whole-tree capture's path is '' — the working directory
              // itself, which `${wd}/` spelled `pkg/`: never matched by a
              // decomposition, and grafted as a directory with an empty name.
              const rebase = (rel: string): string =>
                workingDirectory === ''
                  ? rel
                  : rel === ''
                    ? workingDirectory
                    : `${workingDirectory}/${rel}`
              // Both streams ride the record so a short-circuited repeat run
              // replays them. Best-effort: a stream the record could not keep
              // is left out and replays empty, never as wrong bytes.
              const kept = async (
                name: 'stdout' | 'stderr',
                text: string,
                serverDigest: Digest | undefined | null,
              ): Promise<{ raw?: Uint8Array; digest?: Digest }> => {
                const bytes = new TextEncoder().encode(text)
                if (bytes.length === 0) return {}
                // A small one rides the record itself (`*_raw`), which the
                // replay reads as it reads a digest: two CAS round trips fewer.
                if (bytes.length <= INLINE_STREAM_BYTES) return { raw: bytes }
                // A larger one the server already keeps in CAS is recorded by
                // its digest: no hash, probe or upload of our own.
                if (serverDigest !== undefined && serverDigest !== null) {
                  return { digest: serverDigest }
                }
                const d = sha256(bytes)
                const missing = await client.findMissingBlobs([d]).catch((err: unknown) => {
                  warn(
                    `[vx] vx-reapi: ${req.taskId}'s ${name} probe failed (${errText(err)}) — uploading it`,
                  )
                  return [d]
                })
                if (missing.length === 0) return { digest: d }
                return client.writeBlob(d, bytes).then(
                  () => ({ digest: d }),
                  (err: unknown) => {
                    warn(
                      `[vx] vx-reapi: ${req.taskId}'s ${name} upload failed (${errText(err)}) — recorded without it`,
                    )
                    return {}
                  },
                )
              }
              const [out, err] = await Promise.all([
                kept('stdout', stdout, result.stdout_digest),
                kept('stderr', stderr, result.stderr_digest),
              ])
              // A coarse capture is split into the paths its glob really names
              // before it is recorded — see decomposeOutputDir.
              const declaredGlobs = [
                ...req.outputs.workspaceFiles.filter(isOutputGlob),
                ...req.outputs.files
                  .filter(isOutputGlob)
                  .map((g) => (projectRel === '' ? g : `${projectRel}/${g}`)),
              ].map(outputGlob)
              const recorded: DecomposedOutputs = {
                directories: [],
                files: (result.output_files ?? []).map((f) => ({
                  path: rebase(f.path),
                  digest: f.digest,
                  is_executable: f.is_executable === true,
                })),
                symlinks: (result.output_symlinks ?? []).map((sl) => ({
                  path: rebase(sl.path),
                  target: sl.target,
                })),
              }
              for (const d of result.output_directories ?? []) {
                const rebased = { path: rebase(d.path), tree_digest: d.tree_digest }
                // The record is best-effort like its write below: a Read that
                // fails while splitting failed a task whose action had succeeded.
                const split = await decomposeOutputDir(
                  client,
                  rebased,
                  declaredGlobs,
                  warn,
                  req.workspaceRoot,
                ).catch((err: unknown) => {
                  warn(
                    `[vx] vx-reapi: could not read the Tree for ${rebased.path} (${errText(err)}) — recording it whole`,
                  )
                  return { directories: [rebased], files: [], symlinks: [] }
                })
                append(recorded.directories, split.directories)
                append(recorded.files, split.files)
                append(recorded.symlinks, split.symlinks)
              }
              await client
                .updateActionResult(recordKey, {
                  exit_code: 0,
                  ...(out.digest === undefined ? {} : { stdout_digest: out.digest }),
                  ...(out.raw === undefined ? {} : { stdout_raw: out.raw }),
                  ...(err.digest === undefined ? {} : { stderr_digest: err.digest }),
                  ...(err.raw === undefined ? {} : { stderr_raw: err.raw }),
                  output_files: recorded.files,
                  output_directories: recorded.directories,
                  output_symlinks: recorded.symlinks,
                })
                .then(() => ranHere.set(cacheKey, recordKey))
                .catch((err: Error) =>
                  warn(
                    `[vx] vx-reapi: could not record execution for ${req.taskId}: ${err.message}`,
                  ),
                )
            })(req.cacheKey!)
          : Promise.resolve()
      // Both settle before a restore failure is thrown: the record is still
      // written when the outputs cannot come down, as it was in turn.
      const [, restored] = await Promise.allSettled([recording, materialised])
      if (restored.status === 'rejected') throw unfetched(restored.reason)

      return {
        exitCode: result.exit_code ?? 0,
        durationMs: Math.round((Bun.nanoseconds() - started) / 1e6),
        stdout: req.capture.stdout === false ? '' : stdout,
        stderr: req.capture.stderr === false ? '' : stderr,
        violations: [],
        ...(worker !== undefined && worker !== '' ? { where: worker } : {}),
        ...(deferred
          ? {
              outputs: {
                kind: 'deferred' as const,
                materialize: () => materialiseOutputs(client, matReq, result, warn),
              },
            }
          : req.remoteOnly === true || (result.exit_code ?? 0) !== 0
            ? {}
            : unwritten(req)),
      }
    },
  }
  const run = executor.execute.bind(executor)
  executor.execute = (req) => {
    const started = Bun.nanoseconds()
    return client
      .inAction(() => run(req))
      .catch((err: unknown) => {
        // A step the abort cut short (a record replay, an upstream read, the
        // upload, a restore) ends the task as the abort at Execute does.
        if (req.signal?.aborted === true) return killed(started)
        throw namedRefusal(req.taskId, err)
      })
  }
  return executor
}

/**
 * The run's stop or `exec.timeout` ended the task: as a killed local one
 * ends (143, `SIGTERM`), which core reports timed out when its timer fired.
 */
function killed(started: number): ExecuteResult {
  return {
    exitCode: 143,
    durationMs: Math.round((Bun.nanoseconds() - started) / 1e6),
    stdout: '',
    stderr: '',
    violations: [],
    signal: 'SIGTERM',
  }
}

/**
 * `work`, or a rejection the moment `signal` aborts. The calls `work` made
 * are not cancelled and run on unheard; a write they would lead to is
 * refused by the Fence, which checks the same signal.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work
  // quiet: abandoned on abort, which is the task's outcome
  work.catch(() => undefined)
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/**
 * A gRPC status that escaped `execute` (an Execute the server refused, an
 * upload or upstream read that failed) is the server's answer, not a vx bug. It
 * reached the scheduler as a plain Error and printed as "internal error in
 * <task>"; a UserError prints as the refusal it is.
 */
function namedRefusal(taskId: string, err: unknown): unknown {
  if (isUserError(err) || !(err instanceof Error)) return err
  const status = err as Error & { code?: unknown; details?: unknown }
  if (typeof status.code !== 'number' || typeof status.details !== 'string') return err
  // grpc-js names a code it does not know `undefined` ("42 undefined: …").
  const unnamed = `${status.code} undefined: `
  const said = err.message.startsWith(unnamed)
    ? `gRPC code ${status.code}: ${err.message.slice(unnamed.length)}`
    : err.message
  return new UserError(`${taskId}: the remote server failed the call — ${said}`)
}

/**
 * Server logs are the only diagnostics a worker-side failure produces; fetch
 * the human-readable ones (bounded) and fold them into the thrown error.
 */
async function fetchServerLogs(
  client: ReapiClient,
  logs: ReadonlyArray<{ name: string; digest: Digest; humanReadable: boolean }>,
  warn: (m: string) => void,
): Promise<string> {
  const readable = logs.filter((l) => l.humanReadable && l.digest.size_bytes <= 64 * 1024)
  if (readable.length === 0) return ''
  const parts: string[] = []
  for (const log of readable) {
    const bytes = await client.readBlob(log.digest).catch((err: unknown) => {
      warn(`[vx] vx-reapi: the server log ${log.name} could not be read (${errText(err)})`)
      return null
    })
    if (bytes !== null)
      parts.push(`\n--- server log ${log.name} ---\n${new TextDecoder().decode(bytes)}`)
  }
  return parts.join('')
}

/** Errors for a blob an ActionResult names and the CAS does not hold. */
const casMissing = new WeakSet<Error>()

function missingFromCas(message: string): UserError {
  const err = new UserError(message)
  casMissing.add(err)
  return err
}

/**
 * An execution's outputs or logs that do not come down as the server named
 * them (another digest's bytes, a lying size, a blob the CAS lacks): the
 * bytes stay refused and the task is given back, so vx runs it here. Failed
 * with the integrity error, the task named no next step, though the action
 * may have built fine.
 */
function unfetched(err: unknown): unknown {
  if (!(err instanceof Error) || (!isBlobIntegrityError(err) && !casMissing.has(err))) return err
  return executorFallback(
    `its outputs or logs could not be fetched as the server named them: ${err.message}`,
  )
}

/**
 * stdout/stderr arrive inline OR as a CAS digest; servers choose.
 *
 * `null` is as real as `undefined` here: proto-loader hands back a NULL
 * message field for an absent `stdout_digest` on the `GetActionResult`
 * path, where the `Execute` path leaves it undefined. Reading only for
 * undefined dereferenced the null and crashed the whole execute call —
 * caught by the node_modules chain test the moment the record
 * short-circuit widened past `remote: 'only'`.
 *
 * Only the empty blob's own digest is taken unread: size 0 alone under
 * another hash (a server that leaves `size_bytes` unset) lost the log.
 */
async function readStream(
  client: ReapiClient,
  raw: Uint8Array | undefined,
  digest: Digest | undefined | null,
  what: string,
): Promise<string> {
  if (raw !== undefined && raw !== null && raw.length > 0) return new TextDecoder().decode(raw)
  if (digest !== undefined && digest !== null && !isEmptyBlob(client, digest)) {
    const bytes = await client.readBlob(digest)
    if (bytes === null) {
      throw missingFromCas(`${what} ${digest.hash.slice(0, 12)} is missing from the CAS`)
    }
    return new TextDecoder().decode(bytes)
  }
  return ''
}

/** Forwarded args are placed by core's own `withForwardArgs`, as the local executor's are. */
function fullCommand(req: ExecuteRequest, cdInto: string, projectRel: string): string {
  const command = withForwardArgs(req.command, req.forwardArgs)
  // A remote action gets NO PATH from this machine — sending one would put a
  // host path in the action digest and split every laptop from every runner.
  // But a task's command is normally a package binary (`oxlint`, `tsc`), and
  // the local executor finds those because core prepends the project's
  // `node_modules/.bin` and the child inherits the caller's PATH. Neither
  // reaches a worker, so an unqualified command exits 127. Rebuild the same
  // two entries HERE, from `$PWD` at runtime: hermetic (nothing host-specific
  // enters the digest) and correct in both anchoring modes.
  //
  //   root-anchored → cwd IS the input root, so "$PWD" is the root
  //   otherwise → cwd is the project, so climb back out of projectRel
  const climb =
    projectRel === ''
      ? ''
      : `/${projectRel
          .split('/')
          .map(() => '..')
          .join('/')}`
  const root = cdInto === '' ? `"$PWD${climb}"` : '"$PWD"'
  // Order matters: VX_ROOT is read BEFORE the cd, the project-local bin dir
  // AFTER it, so both are right whichever mode we are in. The project's first,
  // as core's taskBinDirs: a tool the project pins beats the root's. Quoted as
  // the forwarded args are: a project directory is a name like any other, and
  // `it's` ended the quote and ran the rest as script.
  const cd = cdInto === '' ? '' : `cd '${cdInto.replaceAll("'", `'\\''`)}' || exit 1; `
  return (
    `VX_ROOT=${root}; ${cd}` +
    `export PATH="$PWD/node_modules/.bin:$VX_ROOT/node_modules/.bin:$PATH"; ` +
    command
  )
}

/**
 * Core's output rule on this disk, once the outputs landed: a literal the
 * execution never wrote, or no output at all. Core leaves the check to a
 * remote executor, and a run that skipped one went green and was cached.
 */
function unwritten(req: ExecuteRequest): Pick<ExecuteResult, 'outputsMissing'> {
  const missing = missingOutputs([
    { base: req.cwd, globs: req.outputs.files, nestedDirs: [] },
    {
      base: req.workspaceRoot,
      globs: req.outputs.workspaceFiles,
      nestedDirs: [],
      scope: 'workspace',
    },
  ])
  return missing.length === 0 ? {} : { outputsMissing: missing }
}

/**
 * A `!` take-back names what is NOT an output (core's restore gate reads
 * it): requested, `!dist/cache/**` was the path `!dist/cache`, and as a
 * matcher `Bun.Glob('!x')` matches every path but `x`.
 */
const isOutputGlob = (glob: string): boolean => !glob.startsWith('!')

/**
 * `dist/` names the folder `dist`. Core's `normalizeGlob` keeps the slash,
 * which REAPI forbids in an output path, and no path under it matched.
 */
const outputGlob = (glob: string): string => normalizeGlob(glob).replace(/\/$/, '')

/**
 * vx declares output GLOBS; REAPI `output_paths` are LITERAL paths. The
 * mapping the design doc prescribes: each glob contributes the deepest
 * literal prefix above its first wildcard (`dist/**` → `dist`,
 * `build/out-*.js` → `build`), a wildcard-free glob is itself the path, and
 * a glob whose FIRST segment already has the wildcard collapses to `''` —
 * which REAPI defines as "the entire working directory". Passing the raw
 * glob instead would name a file literally called `dist/**`, and the action
 * would return no outputs with no error anywhere. An escaped segment
 * (`\[id\]`, a route directory) is literal: the path names it unescaped.
 */
export function globToOutputPath(glob: string): string {
  return literalHead(glob).path
}

/** `glob`'s literal head, unescaped, and the segments past it: none when the glob is a literal path. */
function literalHead(glob: string): { path: string; rest: string[] } {
  const segments = glob.split('/')
  let i = 0
  while (i < segments.length && isLiteralPattern(segments[i]!.replace(/\\./g, '_'))) i++
  const path = segments
    .slice(0, i)
    .map((seg) => seg.replace(/\\(.)/g, '$1'))
    .join('/')
  return { path, rest: segments.slice(i) }
}

/**
 * The action's environment: `inputs.env` (values read from THIS machine's
 * environment, already folded into the cache key) plus `exec.env.define`
 * (literals from the task config), plus the `FORCE_COLOR` and `NO_COLOR` the
 * local child sees (this machine's, or the `FORCE_COLOR=1` vx sets on every
 * local child). A define wins on collision — it is the more explicit statement
 * of intent. An `inputs.env` name crosses only when the local child gets the
 * same value (`childEnv`, the request's resolved environment): a name the
 * config only TRACKS is in the key but not the local child's environment, and
 * shipping it ran the worker on a value a local run never saw, under the same
 * key. Nothing else from `childEnv` may cross: that is this machine's RESOLVED
 * environment (its PATH, HOME, TMPDIR), and shipping it would put host-specific
 * values into the action identity, splitting every machine from every other.
 *
 * ORDER is deliberately not this function's business. The proto requires
 * environment_variables sorted by name so equivalent Commands hash alike, and
 * `encodeCommand` already sorts every Command it encodes — one owner, byte-
 * pinned against protobufjs. Sorting here too would be a second copy of the
 * same rule, and two copies of a canonicalisation agree until they don't.
 */
export function commandEnvironment(
  inputs: DescribedInputs,
  envDefine: Readonly<Record<string, string>>,
  childEnv: Readonly<Record<string, string | undefined>>,
): Array<{ name: string; value: string }> {
  const merged = new Map<string, string>()
  // An unset name stays unset in the action, as `passThrough` leaves it here:
  // shipping it as "" would run a different command than the key describes.
  for (const e of inputs.env) {
    if (e.value !== undefined && childEnv[e.name] === e.value) merged.set(e.name, e.value)
  }
  for (const [name, value] of Object.entries(envDefine)) merged.set(name, value)
  // The local child keeps this machine's FORCE_COLOR and NO_COLOR (the
  // essential allowlist), unkeyed: the worker forced colour where a local
  // run printed plain, so the same key stored other bytes.
  for (const name of ['FORCE_COLOR', 'NO_COLOR']) {
    const value = childEnv[name]
    if (value !== undefined && !merged.has(name)) merged.set(name, value)
  }
  // Core's exec/env.ts gives the local child FORCE_COLOR=1 unless it already
  // sees FORCE_COLOR or a non-empty NO_COLOR. Without it here a worker
  // stored plain bytes under the key a local run stores coloured ones.
  if (!merged.has('FORCE_COLOR') && !merged.get('NO_COLOR')) merged.set('FORCE_COLOR', '1')
  return [...merged].map(([name, value]) => ({ name, value }))
}

interface OutputPathSets {
  /** v2.1+ `output_paths` — deduped, sorted. */
  outputPaths: string[]
  /** v2.0 legacy split: wildcard-free globs are files, prefix-derived are directories. */
  legacyFiles: string[]
  legacyDirectories: string[]
}

export function outputPathSets(
  req: ExecuteRequest,
  workingDirectory: string,
  projectRel = '',
): OutputPathSets {
  const rebase = (p: string): string =>
    workingDirectory === '' ? p : toPosix(path.relative(workingDirectory, p))
  // Mirror image of `rebase`: when the action runs at the input root, the
  // PROJECT-relative globs are the ones needing a prefix.
  const prefix = (p: string): string =>
    workingDirectory === '' && projectRel !== '' ? `${projectRel}/${p}` : p
  // `app/\[id\]/x` names the file `app/[id]/x`: `literalHead` unescapes.
  const globs = [
    ...req.outputs.files.filter(isOutputGlob).map(prefix),
    ...req.outputs.workspaceFiles.filter(isOutputGlob).map(rebase),
  ].map(outputGlob)
  const paths = new Set<string>()
  const files = new Set<string>()
  const dirs = new Set<string>()
  for (const glob of globs) {
    const { path: literal, rest } = literalHead(glob)
    paths.add(literal)
    // The legacy split has to GUESS what a path is; a wildcard-free glob was
    // declared as a file, a prefix cut at a wildcard is necessarily a dir.
    if (rest.length === 0) files.add(literal)
    else dirs.add(literal)
  }
  return {
    outputPaths: [...paths].sort(),
    legacyFiles: [...files].sort(),
    legacyDirectories: [...dirs].sort(),
  }
}

/**
 * A request as materialisation reads it: `cwd` is where the result's paths
 * are anchored, which is not the project when the action ran at the input
 * root or a record replays; `projectRel` then says where the project is.
 */
type MaterialiseRequest = ExecuteRequest & {
  readonly projectRel?: string
  /**
   * A record replay: it is a cache read, so a blob it cannot fetch fails it
   * (and the task executes) under any capture shape. Only a fresh result
   * whose capture holds more than the outputs warns instead.
   */
  readonly replay?: boolean
  /** The attempt's abort: once it fires, nothing more is written. */
  readonly stop?: AbortSignal
}

/**
 * Bring the action's outputs back to disk. Core's contract is that after an
 * executor returns, the declared outputs are where the task would have
 * written them — that is what lets the ordinary save path tar them up with no
 * knowledge of where the work happened.
 */
export async function materialiseOutputs(
  client: ReapiClient,
  req: MaterialiseRequest,
  result: ActionResult,
  warn: (m: string) => void,
  created?: string[],
): Promise<void> {
  // A glob with a wildcard FIRST segment has no REAPI spelling, so it is sent
  // as '' — whole-working-directory capture — and the worker returns inputs
  // and undeclared siblings alongside the real outputs. There is no way to
  // tell those apart here, so a blob we cannot fetch under that shape only
  // warns; refusing would break builds that are fine. Under a LITERAL capture
  // the server returned only what output_paths named, so every file IS a
  // declared output and an unfetchable one is a hole that `save` would tar up
  // and cache under a key claiming a complete build. That fails the task.
  const wholeTreeCapture = [
    ...(req.outputs?.files ?? []),
    ...(req.outputs?.workspaceFiles ?? []),
  ].some((g) => isOutputGlob(g) && globToOutputPath(g) === '')
  // `abs` names a file a declared glob matches: missing, it is a hole in a
  // declared output under either capture, and warning let `save` cache the
  // short tree under the key.
  const missing = (what: string, hash: string, abs?: string): void => {
    if (!wholeTreeCapture || req.replay === true || (abs !== undefined && isDeclared(abs))) {
      throw missingFromCas(
        `${req.taskId} declared output ${what} is missing from the CAS (${hash.slice(0, 12)}) — re-run it (e.g. --force)`,
      )
    }
    warn(`[vx] vx-reapi: output ${what} missing from CAS (${hash.slice(0, 12)})`)
  }
  // A glob cut at its wildcard captured a directory that holds more than the
  // outputs — `src/*.gen.js` returns all of `src`, inputs included. Only what a
  // declared glob names is written: writing the rest put the worker's copy of
  // the sources over the user's, an edit made during the action was lost, and
  // core, seeing its inputs rewritten, never saved the task. A directory a
  // LITERAL glob names is written whole.
  const projectRel = req.projectRel ?? toPosix(path.relative(req.workspaceRoot, req.cwd))
  const declared = [
    ...(req.outputs?.files ?? [])
      .filter(isOutputGlob)
      .map((g) => (projectRel === '' ? g : `${projectRel}/${g}`)),
    ...(req.outputs?.workspaceFiles ?? []).filter(isOutputGlob),
  ].map(outputGlob)
  const matchers = declared.map((g) => new Bun.Glob(g))
  // Core's restore gate: a `!` take-back, vx's own files and a
  // `node_modules` no glob names are no output either.
  const isOwn = restorableOutput(req.outputs?.files ?? [])
  const isWs = restorableOutput(req.outputs?.workspaceFiles ?? [], 'workspace')
  const isDeclared = (abs: string): boolean => {
    const rel = toPosix(path.relative(req.workspaceRoot, abs))
    const own =
      projectRel === ''
        ? rel
        : rel.startsWith(`${projectRel}/`)
          ? rel.slice(projectRel.length + 1)
          : undefined
    return (own !== undefined && isOwn(own)) || isWs(rel)
  }
  // A declared output, or a path under one a literal glob names whole.
  const underDeclared = (rel: string): boolean => {
    for (let r = rel; r !== '.' && r !== ''; r = path.posix.dirname(r)) {
      if (declared.includes(r) || matchers.some((m) => m.match(r))) return true
    }
    return false
  }
  const fence = new Fence(req.workspaceRoot, underDeclared, req.stop)
  // Every Tree is read and counted before anything is written, and the sum
  // is held to the free inodes: a record split into one entry per glob
  // match fitted Tree by Tree, and its replay wrote them all. One Tree
  // named by many entries is read once.
  const dirs = result.output_directories ?? []
  const trees = new Map<string, ReadTree | null>()
  let expands = 0
  for (const d of dirs) {
    let read = trees.get(d.tree_digest.hash)
    if (read === undefined) {
      read = await readTree(client, d.tree_digest, missing)
      trees.set(d.tree_digest.hash, read)
    }
    if (read === null) continue
    expands += read.entries
    // Past PATH_MAX the walk made the directories of a path the file system
    // then refused with a raw ENAMETOOLONG.
    const dest = fence.lexical(req.cwd, d.path)
    if (read.twice !== undefined) {
      throw new UserError(
        `the server's Tree for ${dest} names ${read.twice} twice in one directory — refused`,
      )
    }
    const longest = Buffer.byteLength(dest) + read.longest
    if (longest >= PATH_MAX) {
      throw new UserError(
        `the server's Tree for ${dest} holds a path ${longest} bytes long, past PATH_MAX (${PATH_MAX}) — refused`,
      )
    }
  }
  const room = expands > 0 ? await freeEntries(req.workspaceRoot) : Infinity
  if (expands > room) {
    const what =
      dirs.length === 1
        ? `Tree for ${fence.lexical(req.cwd, dirs[0]!.path)} expands`
        : `${dirs.length} output directories expand`
    throw new UserError(
      `the server's ${what} to ${expands < 1e6 ? expands : expands.toPrecision(2)} entries, more than the ${room} this file system has free — refused`,
    )
  }
  // A file or link no declared glob names is neither fetched nor written:
  // the workspace root was the only fence, so a result (or a record planted
  // in the action cache) could write `.git/hooks/post-checkout` 0755 or
  // another project's sources. Core's remote ingest refuses the same.
  const files = (result.output_files ?? []).filter((f) =>
    isDeclared(fence.lexical(req.cwd, f.path)),
  )
  // One path under two digests was written at once, as a Tree's twice-named
  // entry was: the file could end up the bytes of neither.
  const byPath = new Map<string, string>()
  for (const f of files) {
    const abs = fence.lexical(req.cwd, f.path)
    const had = byPath.get(abs)
    if (had !== undefined && had !== f.digest.hash) {
      throw new UserError(`the server's result names ${abs} twice — refused`)
    }
    byPath.set(abs, f.digest.hash)
  }
  // Batch the small ones into one round trip; anything larger goes over
  // ByteStream, which is also the only path that can be compressed.
  // A window at a time, as a Tree's files are: one batch read of every
  // small output held them all in memory at once.
  for (const window of fetchWindows(files, (f) => f.digest)) {
    const batched = await client.batchReadBlobs(
      window.filter((f) => isSmallBlob(f.digest)).map((f) => f.digest),
    )
    await mapBounded(window, WRITE_CONCURRENCY, async (f) => {
      const abs = fence.lexical(req.cwd, f.path)
      await fence.dir(path.dirname(abs))
      await makeDir(path.dirname(abs), created)
      await fence.landing(abs)
      // Inlined only when it has bytes: an ActionResult read back through
      // proto-loader (the execution-record replay) carries `contents` as an
      // EMPTY Buffer on every file, and taking that as inline wrote each
      // replayed output empty. An empty file is the next branch. Inline bytes
      // are held to the digest they ride with, as fetched ones are in wire.ts:
      // a server's wrong inline copy was written as the output and cached under
      // the key. A mismatch fetches the blob instead.
      const inline =
        f.contents !== undefined &&
        f.contents.length > 0 &&
        digestWith(client.digest, f.contents).hash === f.digest.hash
      const bytes = inline
        ? f.contents! // inlined by the server (`inline_output_files`): zero fetches
        : isEmptyBlob(client, f.digest)
          ? new Uint8Array()
          : (batched.get(f.digest.hash) ?? (await client.readBlob(f.digest)))
      if (bytes === null) {
        missing(f.path, f.digest.hash, abs)
        return
      }
      const fresh = await writeOutput(abs, bytes, created)
      // REAPI carries the executable bit per output; a build that produces a
      // script and a later task that runs it depends on it surviving. A file
      // written over keeps its old mode: one not executable loses the bit.
      if (f.is_executable === true) await chmod(abs, masked(0o755))
      else if (!fresh) await chmod(abs, masked(0o644))
    })
  }

  // `OutputSymlink` — a declared output that is a link, not a file. Restoring
  // it as a copy would silently change what the next task sees.
  for (const sl of result.output_symlinks ?? []) {
    const abs = fence.lexical(req.cwd, sl.path)
    if (!isDeclared(abs)) continue
    await fence.dir(path.dirname(abs))
    await makeDir(path.dirname(abs), created)
    await fence.symlink(sl.target, abs, created)
  }

  for (const d of dirs) {
    const read = trees.get(d.tree_digest.hash)
    if (read === null || read === undefined) continue
    const dest = fence.lexical(req.cwd, d.path)
    const whole = isDeclared(dest)
    await materialiseTree(client, fence, dest, read, missing, created, whole ? null : isDeclared)
  }
  await fence.verifyLinks()
}

/**
 * Where a server's paths may land: under the workspace root, through no link
 * that leads out of it. The ActionResult is the server's word — a fresh one or
 * a record replayed from its action cache — and its paths and Tree names were
 * joined as given: `../../../.bashrc`, a Tree name `..`, a symlink `a -> ~`
 * followed by a directory `a` holding `.ssh/authorized_keys`, a file written
 * through a link the result placed, or a link out of the tree that the save
 * then packed and uploaded. Each is refused as the server's fault. A
 * directory's check is memoized: it is created a real directory right after,
 * and a link is never placed over a directory (`rm` without `recursive` refuses
 * one). An absolute path needs no case of its own: the join lands it where it
 * names, and the containment check judges that.
 */
class Fence {
  private realRoot: string | undefined
  private readonly checked = new Set<string>()
  private readonly links: { abs: string; target: string }[] = []
  private readonly root: string
  private readonly realDirs = new Map<string, Promise<string>>()

  constructor(
    root: string,
    /** A workspace-relative path the task declared as output, or under one. */
    private readonly declared: (rel: string) => boolean = () => true,
    /**
     * Once aborted, nothing more is written: each write is preceded by
     * `landing` or `dir`, which then refuse. A Read already in flight when
     * the attempt was abandoned lands here, not on disk.
     */
    private readonly stop?: AbortSignal,
  ) {
    this.root = path.resolve(root)
  }

  /**
   * Where a file write really lands, judged after the result's links are
   * placed: a declared link to `.git/hooks`, then a declared directory
   * under it, wrote an executable hook (both inside the root, so the
   * containment checks passed). The landing must itself be declared.
   */
  async landing(abs: string): Promise<void> {
    // quiet: a local realpath; the root as given stands
    this.realRoot ??= await realpath(this.root).catch(() => this.root)
    const dir = path.dirname(abs)
    let real = this.realDirs.get(dir)
    if (real === undefined) {
      real = realpath(dir)
      this.realDirs.set(dir, real)
    }
    const rel = toPosix(path.relative(this.realRoot, path.join(await real, path.basename(abs))))
    if (rel === '..' || rel.startsWith('../') || path.isAbsolute(rel) || !this.declared(rel))
      throw this.refuse(abs)
    this.stop?.throwIfAborted()
  }

  /** `rel` joined under `base`, refused when the join leaves the root. */
  lexical(base: string, rel: string): string {
    // A NUL reached the file system as a raw ERR_INVALID_ARG_VALUE.
    if (rel.includes('\0')) throw this.refuse(rel)
    const abs = path.resolve(base, rel)
    if (abs !== this.root && !abs.startsWith(this.root + path.sep)) throw this.refuse(rel)
    return abs
  }

  /** A Tree entry's name: one path component, as REAPI defines it. */
  name(at: string, name: string): string {
    if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) {
      throw this.refuse(path.join(at, name))
    }
    return path.join(at, name)
  }

  /** `dir`, or its deepest existing ancestor, resolves inside the root. */
  async dir(dir: string): Promise<void> {
    this.stop?.throwIfAborted()
    if (this.checked.has(dir)) return
    // quiet: a local realpath; the root as given stands
    this.realRoot ??= await realpath(this.root).catch(() => this.root)
    let probe = dir
    for (;;) {
      // quiet: a local path not there yet: its parent is checked
      const real = await realpath(probe).catch(() => null)
      if (real !== null) {
        if (real !== this.realRoot && !real.startsWith(this.realRoot + path.sep)) {
          throw this.refuse(dir)
        }
        break
      }
      if (probe === this.root || path.dirname(probe) === probe) break
      probe = path.dirname(probe)
    }
    this.stop?.throwIfAborted()
    this.checked.add(dir)
  }

  /**
   * A link whose target, read from where it stands, stays under the root,
   * placed only where a declared output lands: through an earlier link it
   * planted a hook or replaced another project's file.
   */
  async symlink(target: string, abs: string, created: string[] | undefined): Promise<void> {
    const to = path.resolve(path.dirname(abs), target)
    if (target.includes('\0') || (to !== this.root && !to.startsWith(this.root + path.sep))) {
      throw this.refuse(`${abs} -> ${target}`)
    }
    await this.landing(abs)
    await placeSymlink(target, abs, created)
    // A link re-placed at `abs` moves every directory under it: a memo
    // judged through the old one let the next write land through the new.
    for (const memo of [this.realDirs, this.checked]) {
      for (const dir of memo.keys()) {
        if (dir === abs || dir.startsWith(abs + path.sep)) memo.delete(dir)
      }
    }
    this.links.push({ abs, target })
  }

  /**
   * Every placed link, resolved as the OS follows it. The text check above
   * collapses `x/..` where the OS follows `x`: with `x ->..` placed, `y ->
   * x/../../outside` reads as inside and leads out. Judged once all are placed,
   * since a later link changes what an earlier one names. An escaping link is
   * removed before the refusal.
   */
  async verifyLinks(): Promise<void> {
    // quiet: a local realpath; the root as given stands
    this.realRoot ??= await realpath(this.root).catch(() => this.root)
    for (const { abs, target } of this.links) {
      const to = await resolveThrough(
        path.isAbsolute(target) ? target : `${path.dirname(abs)}${path.sep}${target}`,
      )
      if (to !== this.realRoot && !to.startsWith(this.realRoot + path.sep)) {
        await rm(abs, { force: true })
        throw this.refuse(`${abs} -> ${target}`)
      }
    }
  }

  private refuse(what: string): UserError {
    return new UserError(
      `the server returned an output outside the workspace (${what}) — refused; nothing is written outside ${this.root}`,
    )
  }
}

/** A write that never follows a link standing at its path. */
const WRITE_NOFOLLOW =
  constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW

/**
 * The three ways materialisation touches disk. Given `created` (a replay that
 * may have to be taken back), each also records what did not exist before it:
 * the outermost directory `mkdir` made, a file `wx` could create, a link that
 * found its name free. One syscall in the usual case, where core has cleaned.
 */
async function makeDir(dir: string, created: string[] | undefined): Promise<void> {
  const first = await mkdir(dir, { recursive: true })
  if (first !== undefined) created?.push(first)
}

/** Writes `bytes` at `abs`; true when it made the file (the name was free). */
async function writeOutput(
  abs: string,
  bytes: Uint8Array,
  created: string[] | undefined,
): Promise<boolean> {
  // `wx` first, recorded or not: a name found free needs no mode reset after.
  try {
    await writeFile(abs, bytes, { flag: 'wx' })
    created?.push(abs)
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
  }
  // A link at the path is replaced, never written through: the result may have
  // placed it.
  await writeFile(abs, bytes, { flag: WRITE_NOFOLLOW }).catch(async (err: unknown) => {
    if ((err as NodeJS.ErrnoException).code !== 'ELOOP') throw err
    await unlink(abs)
    await writeFile(abs, bytes, { flag: WRITE_NOFOLLOW })
  })
  return false
}

/**
 * `p` as the OS resolves it: one component at a time, a link's target
 * spliced in where it stands, so `x/..` leaves what `x` names. Bun's
 * `realpath` collapses `..` as text before it follows a link, which is the
 * very reading this must not make. A missing component is taken as text;
 * a loop (which the OS refuses to follow) stops where it is.
 */
async function resolveThrough(p: string): Promise<string> {
  const parts = (s: string): string[] => s.split(/[\\/]/).filter((c) => c !== '' && c !== '.')
  let at = path.parse(p).root
  const todo = parts(p)
  for (let hops = 0; todo.length > 0;) {
    const c = todo.shift()!
    if (c === '..') {
      at = path.dirname(at)
      continue
    }
    const next = path.join(at, c)
    // quiet: a local path that is no link
    const target = await readlink(next).catch(() => null)
    if (target === null || ++hops > 40) {
      at = next
      continue
    }
    if (path.isAbsolute(target)) at = path.parse(target).root
    todo.unshift(...parts(target))
  }
  return at
}

async function placeSymlink(
  target: string,
  abs: string,
  created: string[] | undefined,
): Promise<void> {
  try {
    await symlink(target, abs)
    created?.push(abs)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    await rm(abs, { force: true })
    await symlink(target, abs)
  }
}

/** A stream up to this size is recorded inline (`stdout_raw`, `stderr_raw`), not as a CAS blob. */
const INLINE_STREAM_BYTES = 64 * 1024

/** Small blobs a restore holds in memory at once, fetched batched. */
const TREE_FETCH_WINDOW_BYTES = 64 * 1024 * 1024

/** A Tree read, its children by digest, and what it writes. */
interface ReadTree extends TreeShape {
  root: Directory
  byDigest: Map<string, Directory>
}

/**
 * An `OutputDirectory` points at the digest of an encoded **`Tree` proto**
 * (root Directory + every descendant), NOT at a Directory to be walked with
 * the `GetTree` RPC. Reading it as the latter is a real interop bug — it was
 * this module's first version — because `GetTree` takes a Directory root and
 * would either error or, worse, traverse something else.
 */
async function readTree(
  client: ReapiClient,
  treeDigest: Digest,
  missing: (what: string, hash: string, abs?: string) => void,
): Promise<ReadTree | null> {
  const blob = await client.readBlob(treeDigest)
  if (blob === null) {
    missing('tree', treeDigest.hash)
    return null
  }
  const tree = decodeTreeWithBytes(blob)
  if (tree.root === undefined) {
    missing('tree (no root directory)', treeDigest.hash)
    return null
  }
  // Children are addressed by the digest of the bytes the WORKER encoded.
  // Re-encoding our parse reproduces it only when both encoders agree byte for
  // byte, and a child that did not was "not present in the Tree blob", the miss
  // decomposeOutputDir's own comment measured.
  const byDigest = new Map<string, Directory>()
  tree.children.forEach((child, i) => byDigest.set(tree.childDigests[i]!, child))
  return { root: tree.root, byDigest, ...treeShape(tree.root, byDigest) }
}

/** What a Tree writes: its paths, and the bytes of its longest one. */
interface TreeShape {
  entries: number
  longest: number
  /** A name some directory of the Tree holds more than once. */
  twice?: string
}

/** Bytes a path may hold, its terminating NUL included (limits.h). */
const PATH_MAX = process.platform === 'darwin' ? 1024 : 4096

/**
 * The paths `root` expands to on disk, itself included, and the bytes of
 * the longest below it. A Tree may name one subtree under many names, so 41
 * directories can expand to 2^41 paths, and the walk wrote until the disk
 * gave out: counted once per distinct directory, a Tree that expands past
 * what the file system has free is refused unwritten. Walked without
 * recursion: a Tree 100 000 directories deep overflowed the stack.
 */
function treeShape(root: Directory, byDigest: ReadonlyMap<string, Directory>): TreeShape {
  const shapes = new Map<string, TreeShape>()
  const shapeOf = (dir: Directory): TreeShape => {
    // REAPI holds a Directory's names unique: two entries of one name were
    // written at once, and the file could end up the bytes of neither.
    const names = new Set<string>()
    let twice: string | undefined
    for (const n of [...dir.files, ...dir.directories, ...dir.symlinks]) {
      if (names.has(n.name)) twice ??= n.name
      names.add(n.name)
    }
    let entries = 1 + dir.files.length + dir.symlinks.length
    let longest = 0
    for (const f of [...dir.files, ...dir.symlinks]) {
      longest = Math.max(longest, 1 + Buffer.byteLength(f.name))
    }
    for (const d of dir.directories) {
      const below = shapes.get(d.digest.hash)
      if (below === undefined) continue
      entries += below.entries
      longest = Math.max(longest, 1 + Buffer.byteLength(d.name) + below.longest)
      twice ??= below.twice
    }
    return { entries, longest, ...(twice === undefined ? {} : { twice }) }
  }
  // Each directory after its children: a child under many names is shaped once.
  const stack: Array<{ dir: Directory; hash: string; open: boolean }> = [
    { dir: root, hash: '', open: false },
  ]
  for (;;) {
    const top = stack.at(-1)!
    if (top.hash !== '' && shapes.has(top.hash)) {
      stack.pop()
      continue
    }
    if (!top.open) {
      top.open = true
      for (const d of top.dir.directories) {
        const node = byDigest.get(d.digest.hash)
        if (node !== undefined && !shapes.has(d.digest.hash)) {
          stack.push({ dir: node, hash: d.digest.hash, open: false })
        }
      }
      continue
    }
    stack.pop()
    const shape = shapeOf(top.dir)
    if (top.hash === '') return shape
    shapes.set(top.hash, shape)
  }
}

/** Writes a Tree `readTree` read and `materialiseOutputs` counted. */
async function materialiseTree(
  client: ReapiClient,
  fence: Fence,
  destDir: string,
  { root, byDigest }: ReadTree,
  // Same policy as the file path: under a literal capture an unmaterialisable
  // entry is a hole in a DECLARED output directory, so it fails the task.
  missing: (what: string, hash: string, abs?: string) => void,
  created: string[] | undefined,
  // Null writes the whole Tree; otherwise only an entry it names, or one
  // under a directory it names, is written.
  declared: ((abs: string) => boolean) | null,
): Promise<void> {
  // Files are gathered from the whole tree before any is fetched: one
  // BatchReadBlobs per DIRECTORY was a round trip each, so a `dist/` of 200
  // directories restored in 200 sequential calls. Windows bound what is held. A
  // symlink placed later in the walk lies under a directory not yet visited, so
  // no file gathered earlier is written through one.
  const files: { abs: string; f: Directory['files'][number] }[] = []
  const walk = async (dir: Directory, at: string, whole: boolean): Promise<void> => {
    const wanted = (abs: string): boolean => whole || declared!(abs)
    const here = dir.files.filter((f) => wanted(fence.name(at, f.name)))
    const symlinks = dir.symlinks.filter((sl) => wanted(fence.name(at, sl.name)))
    if (whole || here.length + symlinks.length > 0) {
      await fence.dir(at)
      await makeDir(at, created)
    }
    for (const f of here) files.push({ abs: path.join(at, f.name), f })
    for (const sl of symlinks) {
      await fence.symlink(sl.target, path.join(at, sl.name), created)
    }
    for (const child of dir.directories) {
      const childAt = fence.name(at, child.name)
      const node = byDigest.get(child.digest.hash)
      if (node === undefined) {
        if (wanted(childAt)) {
          missing(`${childAt} (not present in the Tree blob)`, child.digest.hash)
        }
        continue
      }
      await walk(node, childAt, whole || declared!(childAt))
    }
  }
  await walk(root, destDir, declared === null)

  for (const window of fetchWindows(files, (w) => w.f.digest)) {
    const batched = await client.batchReadBlobs(
      window.filter((w) => isSmallBlob(w.f.digest)).map((w) => w.f.digest),
    )
    await mapBounded(window, WRITE_CONCURRENCY, async ({ abs, f }) => {
      const bytes = isEmptyBlob(client, f.digest)
        ? new Uint8Array()
        : (batched.get(f.digest.hash) ?? (await client.readBlob(f.digest)))
      if (bytes === null) {
        missing(abs, f.digest.hash, abs)
        return
      }
      await fence.landing(abs)
      const fresh = await writeOutput(abs, bytes, created)
      // NodeProperties.unix_mode is authoritative when the server sent it.
      const mode = f.node_properties?.unixMode
      // Permission bits only: a server's setuid or setgid bit is not a build output's.
      if (mode !== undefined) await chmod(abs, masked(mode))
      else if (f.is_executable) await chmod(abs, masked(0o755))
      // A file written over keeps its old mode: one not executable loses the bit.
      else if (!fresh) await chmod(abs, masked(0o644))
    })
  }
}

/**
 * The empty blob, written without a read. Size 0 alone is not it: a server
 * that leaves `size_bytes` unset restored every output empty, and the save
 * cached them. Any other hash is read, and refused for its size there.
 */
const isEmptyBlob = (client: ReapiClient, d: Digest): boolean =>
  Number(d.size_bytes) === 0 && d.hash === digestWith(client.digest, new Uint8Array()).hash

/** A blob fetched in a batch read, and so held in memory with its window. */
const isSmallBlob = (d: Digest): boolean =>
  Number(d.size_bytes) > 0 && Number(d.size_bytes) <= 1024 * 1024

/** `items` cut where their small blobs reach `TREE_FETCH_WINDOW_BYTES`. */
function fetchWindows<T>(items: readonly T[], digestOf: (item: T) => Digest): T[][] {
  const windows: T[][] = []
  for (let i = 0; i < items.length;) {
    let held = 0
    let j = i
    while (j < items.length && (j === i || held < TREE_FETCH_WINDOW_BYTES)) {
      const d = digestOf(items[j]!)
      if (isSmallBlob(d)) held += Number(d.size_bytes)
      j++
    }
    windows.push(items.slice(i, j))
    i = j
  }
  return windows
}

/**
 * A mode as this machine gives it: minus the umask, as a local build and
 * core's restore do. A server's 0777 was written world-writable under
 * umask 022, and 0755 world-readable under 077.
 */
function masked(mode: number): number {
  return mode & 0o777 & ~process.umask()
}

/**
 * The files `dir`'s file system can still create: its free inodes, or its
 * free blocks where it keeps no inode count (btrfs reports 0 of 0). Asked of
 * the nearest ancestor that exists; unbounded when none answers.
 */
async function freeEntries(dir: string): Promise<number> {
  for (let at = dir; ; at = path.dirname(at)) {
    // quiet: a path not there yet: its parent answers
    const fs = await statfs(at).catch(() => null)
    if (fs !== null) return fs.files > 0 ? fs.ffree : fs.bavail
    if (path.dirname(at) === at) return Infinity
  }
}

/** Output files `materialiseOutputs` writes at once. */
const WRITE_CONCURRENCY = 32

const toPosix = (p: string): string => p.split(path.sep).join('/')
