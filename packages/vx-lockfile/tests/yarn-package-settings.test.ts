// yarn() folds what yarn.lock does not record of the root package.json: its
// `resolutions` and its dependency ranges (yarn-classic-root-deps.test.ts).
// `workspaces.nohoist` and `installConfig` configure the install, so they
// key nothing, and neither does the rest.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { yarn } from '../src/index.js'
import { lockedKey } from './helpers/key.js'

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'vx-yarn-pkg-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const key = async (): Promise<string> => {
  return JSON.stringify(await lockedKey(yarn(), root, path.join(root, '.vx', 'cache')))
}
const manifest = (pkg: Record<string, unknown>): Promise<void> =>
  writeFile(path.join(root, 'package.json'), JSON.stringify(pkg))

it("the root package.json's resolutions key every task, and no install setting in it does", async () => {
  await manifest({ name: 'root', workspaces: ['packages/*'] })
  const base = await key()
  const enc = new TextEncoder()
  const ctx = { workspaceRoot: root, cacheDir: root, warn() {}, projects: [] }
  const affectedBy = (after: unknown): unknown =>
    yarn().fingerprint!.affected(
      { file: 'package.json', before: enc.encode('{}'), after: enc.encode(JSON.stringify(after)) },
      ctx,
    )
  for (const pkg of [
    { workspaces: { packages: ['packages/*'], nohoist: ['**/x'] } },
    { installConfig: { pnp: true } },
    { scripts: { build: 'x' } },
  ]) {
    await manifest(pkg)
    expect(await key()).toBe(base)
    expect(await affectedBy(pkg)).toEqual([])
  }
  await manifest({ resolutions: { 'is-odd/is-number': '7.0.0' } })
  expect(await key()).not.toBe(base)
  expect(await affectedBy({ resolutions: { x: '1' } })).toBeUndefined()
})
