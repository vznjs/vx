import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

/** Linux statfs magics of network file systems: a server's clock and disk. */
const NETWORK_FS = new Set([
  0x6969, // nfs
  0x517b, // smb
  0xff534d42, // cifs
  0xfe534d42, // smb2
  0x65735546, // fuse (sshfs, s3fs, …)
  0x01021997, // 9p
  0x00c36400, // ceph
  0x5346414f, // afs
  0x0bd00bd0, // lustre
  0x6a656a63, // virtiofs
  0x786f4256, // vboxsf
])

/** Whether `dir` lies on a network file system, by its magic; false where none tells (macOS). */
export function onNetworkFs(dir: string): boolean {
  if (process.platform !== 'linux') return false
  try {
    return NETWORK_FS.has(Number(fs.statfsSync(dir).type))
  } catch {
    return false
  }
}

const asked = new Map<string, boolean>()
const ASKED_MAX = 10_000

function networked(file: string): boolean {
  const dir = path.dirname(file)
  let known = asked.get(dir)
  if (known === undefined) {
    if (asked.size >= ASKED_MAX) asked.clear()
    asked.set(dir, (known = onNetworkFs(dir)))
  }
  return known
}

const named = (err: unknown, file: string): unknown =>
  Object.assign(err as NodeJS.ErrnoException, { path: file })

/**
 * Throws what a write of `file` could not say. A network client sends bytes
 * after `write` returned, so a full disk or a quota there is reported by
 * `close`, whose error Bun drops: a restore was green over cut-off files. A
 * local disk refuses the `write` itself and costs one `statfs` a folder here.
 */
export async function assertWritten(file: string): Promise<void> {
  if (!networked(file)) return
  const h = await fsp.open(file, 'r')
  try {
    await h.sync()
  } catch (err) {
    throw named(err, file)
  } finally {
    await h.close()
  }
}
