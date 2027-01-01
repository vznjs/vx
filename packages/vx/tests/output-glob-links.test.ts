// Edge cases where what the output walk takes, what the clean deletes and
// what the temp sweep touches disagreed with the rules they share: project
// boundaries are hard, links out of the project are never followed for a
// delete, and a committed file is never deleted.

import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { cleanOutputs } from '../src/cache/inputs.js'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
function tmp(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), 'vx-glob-links-'))
  made.push(d)
  return d
}

it('the restore-temp sweep never reaches through a link out of the project', async () => {
  // It ran before the link refusal, so a file named like a temp outside the
  // project was gone before the clean refused the link.
  const d = tmp()
  const outside = tmp()
  writeFileSync(path.join(outside, '.vx-tmp-zzzzz-1'), 'theirs')
  symlinkSync(outside, path.join(d, 'out'))
  await cleanOutputs({
    projectDir: d,
    outputs: ['out/a.txt'],
    nestedProjectDirs: [],
    committed: () => false,
  }).catch(() => undefined)
  expect(existsSync(path.join(outside, '.vx-tmp-zzzzz-1'))).toBe(true)
})

it('the restore-temp sweep spares a committed file named like a temp', async () => {
  const d = tmp()
  mkdirSync(path.join(d, 'out'))
  writeFileSync(path.join(d, 'out/.vx-tmp-zzzzz-1'), 'mine')
  await cleanOutputs({
    projectDir: d,
    outputs: ['out/a.txt'],
    nestedProjectDirs: [],
    committed: () => true,
  })
  expect(existsSync(path.join(d, 'out/.vx-tmp-zzzzz-1'))).toBe(true)
})

it('an escaped literal output directory is pruned like a plain one', async () => {
  // `out/\[x\]` names one path (a Next.js route dir), but the prune scope
  // read the `\` as a wildcard and left the emptied directory, which then
  // blocks a restore that holds a file there.
  const d = tmp()
  for (const n of ['x', '[x]']) {
    mkdirSync(path.join(d, 'out', n), { recursive: true })
    writeFileSync(path.join(d, 'out', n, 'f'), '1')
  }
  await cleanOutputs({
    projectDir: d,
    outputs: ['out/x', 'out/\\[x\\]'],
    nestedProjectDirs: [],
    committed: () => false,
  })
  expect(existsSync(path.join(d, 'out/x'))).toBe(false)
  expect(existsSync(path.join(d, 'out/[x]'))).toBe(false)
})
