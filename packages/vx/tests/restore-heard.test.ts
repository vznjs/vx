// A restore swaps each changed file into place. A watcher of the folder hears
// a name move away and a name appear: the last word on the output must be that
// it is there, or a watching compiler drops the file and keeps its old copy.
import { dlopen, FFIType } from 'bun:ffi'
import { expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { renameOver } from '../src/util/write-file.js'

const MOVED_FROM = 0x40
const MOVED_TO = 0x80
const NONBLOCK = 0x800

it.skipIf(process.platform !== 'linux')(
  'the last a watcher hears of a file renamed over is that it is there',
  async () => {
    const libc = dlopen('libc.so.6', {
      inotify_init1: { args: [FFIType.i32], returns: FFIType.i32 },
      inotify_add_watch: {
        args: [FFIType.i32, FFIType.cstring, FFIType.u32],
        returns: FFIType.i32,
      },
      read: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
      close: { args: [FFIType.i32], returns: FFIType.i32 },
    }).symbols
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vx-heard-'))
    const fd = libc.inotify_init1(NONBLOCK)
    try {
      writeFileSync(path.join(dir, 'out'), 'old')
      writeFileSync(path.join(dir, '.temp'), 'new')
      libc.inotify_add_watch(fd, Buffer.from(`${dir}\0`), MOVED_FROM | MOVED_TO)
      await renameOver(path.join(dir, '.temp'), path.join(dir, 'out'))
      const buf = Buffer.alloc(4096)
      const n = Number(libc.read(fd, buf, buf.length))
      const heard: number[] = []
      for (let at = 0; at < n; at += 16 + buf.readUInt32LE(at + 12)) {
        const name = buf.toString('utf8', at + 16, at + 16 + buf.readUInt32LE(at + 12))
        if (name.replace(/\0+$/, '') === 'out') heard.push(buf.readUInt32LE(at + 4))
      }
      expect(heard.at(-1)).toBe(MOVED_TO)
      expect(readFileSync(path.join(dir, 'out'), 'utf8')).toBe('new')
    } finally {
      libc.close(fd)
      rmSync(dir, { recursive: true, force: true })
    }
  },
)
