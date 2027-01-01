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

/** Those a Windows share is mounted as. */
const SMB = new Set([0xff534d42, 0xfe534d42])

function fsTypeOf(dir: string): number | undefined {
  if (process.platform !== 'linux') return undefined
  for (let at = dir; ; at = path.dirname(at)) {
    try {
      return Number(fs.statfsSync(at).type) >>> 0
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || path.dirname(at) === at)
        return undefined
    }
  }
}

/** Whether `dir` lies on an SMB share; asked as `onNetworkFs` is. */
export function onSmbShare(dir: string): boolean {
  return SMB.has(fsTypeOf(dir) ?? 0)
}

/**
 * Whether `dir` lies on a network file system, by its magic; false where none
 * tells (macOS). One not made yet answers as the folder it will be made in.
 */
export function onNetworkFs(dir: string): boolean {
  return NETWORK_FS.has(fsTypeOf(dir) ?? 0)
}

const asked = new Map<string, boolean>()
const ASKED_MAX = 10_000

/** Whether `networkedDir` can tell: off Linux it says no of a share too. */
export const networksKnown = process.platform === 'linux'

/** Whether `dir` lies on a network file system, statted once a process. */
export function networkedDir(dir: string): boolean {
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
  if (!networkedDir(path.dirname(file))) return
  const h = await fsp.open(file, 'r')
  try {
    await h.sync()
  } catch (err) {
    throw named(err, file)
  } finally {
    await h.close()
  }
}
