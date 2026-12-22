// One executor over the in-process fake, on a throwaway workspace whose `pkg`
// holds one declared input: what the suites of a remote result share.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ExecuteRequest, ExecuteResult } from '@vzn/vx'
import { reapiExecutor } from '../../src/executor.js'
import { decodeDirectory, encodeDirectory, encodeTree, sha256 } from '../../src/merkle.js'
import { type Directory, ReapiClient } from '../../src/wire.js'
import { type FakeReapi, startFakeReapi } from './fake-reapi.js'

/** The git blob id of the bytes `in.txt` holds. */
const IN_OID = '4935e88d323e7973308dd73cccf2837fc3c7de22'

/** As the packed response spells one. */
interface StoredDigest {
  hash: string
  sizeBytes: number
}

export interface Rig {
  readonly fake: FakeReapi
  readonly root: string
  request(over?: Record<string, unknown>): ExecuteRequest
  /** One request through an executor of its own, and what it warned. */
  run(
    over?: Record<string, unknown>,
    opts?: Record<string, unknown>,
  ): Promise<ExecuteResult & { warns: string[] }>
  /** A blob in the store, its digest as a response spells one. */
  put(text: string): StoredDigest
  /** A Tree of these files (`null`: an empty folder) and links, in the store. */
  tree(files: Record<string, string | null>, links?: Record<string, string>): StoredDigest
  count(method: string): number
  /** The files and links the last Execute's input root holds, links with their target. */
  sent(): Record<string, string>
  /** Drops the workspace and starts the next test on a fresh one. */
  reset(): Promise<void>
  stop(): Promise<void>
}

export async function executorRig(): Promise<Rig> {
  const fake = await startFakeReapi()
  let root = ''
  const fresh = async (): Promise<void> => {
    root = await mkdtemp(path.join(tmpdir(), 'vx-exec-rig-'))
    await mkdir(path.join(root, 'pkg', 'src'), { recursive: true })
    await writeFile(path.join(root, 'pkg', 'src', 'in.txt'), 'in\n')
    fake.onExecute = () => ({ response: { result: { exit_code: 0 } } })
  }
  await fresh()
  const drop = () => rm(root, { recursive: true, force: true })
  const store = (data: Uint8Array): StoredDigest => {
    const d = fake.put(data)
    return { hash: d.hash, sizeBytes: d.size_bytes }
  }
  const put = (text: string): StoredDigest => store(new TextEncoder().encode(text))
  const lastInputRoot = (): string => {
    const action = fake.calls.filter((c) => c.method === 'Execute').at(-1)!.request[
      'action_digest'
    ] as { hash: string }
    // Action { command_digest = 1, input_root_digest = 2 }, each a Digest { hash = 1 }.
    const bytes = Buffer.from(fake.blobs.get(action.hash)!)
    return bytes.toString('latin1').match(/[0-9a-f]{64}/g)![1]!
  }
  const rig: Rig = {
    fake,
    get root() {
      return root
    },
    request: (over = {}) =>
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
        outputs: { files: [], workspaceFiles: [] },
        inputs: {
          files: [{ path: 'pkg/src/in.txt', digest: IN_OID }],
          env: [],
          runtime: [],
          workspaceRuntime: [],
          upstream: [],
          configDigest: 'y',
        },
        ...over,
      }) as unknown as ExecuteRequest,
    async run(over, opts) {
      const client = new ReapiClient({ endpoint: fake.endpoint })
      const warns: string[] = []
      try {
        const res = await reapiExecutor(client, {
          warn: (m: string) => warns.push(m),
          ...opts,
        }).execute(rig.request(over))
        return { ...res, warns }
      } finally {
        client.close()
      }
    },
    put,
    tree(files, links = {}) {
      const dirs = new Map<string, Directory>([['', { files: [], directories: [], symlinks: [] }]])
      const dirOf = (at: string): Directory => {
        const held = dirs.get(at)
        if (held !== undefined) return held
        const made: Directory = { files: [], directories: [], symlinks: [] }
        dirs.set(at, made)
        dirOf(parent(at))
        return made
      }
      const parent = (at: string): string => (at.includes('/') ? path.posix.dirname(at) : '')
      for (const [at, text] of Object.entries(files)) {
        if (text === null) dirOf(at)
        else {
          const digest = fake.put(new TextEncoder().encode(text))
          const name = path.posix.basename(at)
          dirOf(parent(at)).files.push({ name, digest, is_executable: false })
        }
      }
      for (const [at, target] of Object.entries(links)) {
        dirOf(parent(at)).symlinks.push({ name: path.posix.basename(at), target })
      }
      // Deepest first: a folder's digest needs its children's.
      const children: Directory[] = []
      for (const at of [...dirs.keys()]
        .filter((d) => d !== '')
        .sort((a, b) => b.split('/').length - a.split('/').length)) {
        const dir = dirs.get(at)!
        children.push(dir)
        dirs.get(parent(at))!.directories.push({
          name: path.posix.basename(at),
          digest: sha256(encodeDirectory(dir)),
        })
      }
      return store(encodeTree(dirs.get('')!, children))
    },
    count: (method) => fake.calls.filter((c) => c.method === method).length,
    sent() {
      const found: Record<string, string> = {}
      const walk = (hash: string, at: string): void => {
        const dir = decodeDirectory(fake.blobs.get(hash) ?? new Uint8Array())
        for (const f of dir.files) {
          found[at + f.name] = new TextDecoder().decode(fake.blobs.get(f.digest.hash))
        }
        for (const l of dir.symlinks) found[at + l.name] = `-> ${l.target}`
        for (const d of dir.directories) walk(d.digest.hash, `${at}${d.name}/`)
      }
      walk(lastInputRoot(), '')
      return found
    },
    async reset() {
      await drop()
      await fresh()
    },
    async stop() {
      fake.stop()
      await drop()
    },
  }
  return rig
}
