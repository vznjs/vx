// A file's ctime moves when vx clears another name of it, which writes nothing.
// An edit put back with its old date meanwhile is a write.
import { link, lstat, mkdtemp, rm, unlink, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { removalStarted, writtenMs } from '../src/memo/index.js'

let dir = ''
const OLD = new Date(Date.now() - 60_000)
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'vx-written-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

it('a file put back with its old date while vx clears outputs was written then', async () => {
  const [file, output] = [path.join(dir, 'a.txt'), path.join(dir, 'out.txt')]
  await writeFile(file, 'old')
  await writeFile(output, '1')
  await utimes(file, OLD, OLD)
  const removal = removalStarted()
  removal.going(output)
  await writeFile(file, 'new')
  await writeFile(file, 'old')
  await utimes(file, OLD, OLD)
  await unlink(output)
  removal.ended()
  await utimes(dir, OLD, OLD)
  const st = await lstat(file)
  expect(writtenMs(file, st)).toBe(st.ctimeMs)
})

it('a file whose other name vx cleared was not', async () => {
  const [file, output] = [path.join(dir, 'a.txt'), path.join(dir, 'out.txt')]
  await writeFile(file, 'old')
  await link(file, output)
  await utimes(file, OLD, OLD)
  const removal = removalStarted()
  removal.going(output)
  await unlink(output)
  removal.ended()
  await utimes(dir, OLD, OLD)
  const st = await lstat(file)
  expect(Math.round(writtenMs(file, st))).toBe(OLD.getTime())
})
