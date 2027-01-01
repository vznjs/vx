// `vx lock` refuses outputs that lie behind a link, and names the folder to
// declare, so a run does not learn it after the command has run.
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { TIMEOUT } from './helpers/orchestrator-fixture.js'
import { BIN, vxSync } from './helpers/vx.js'

let root: string
let app: string

beforeEach(async () => {
  root = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-lock-linked-out-')))
  app = path.join(root, 'packages', 'a')
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'r', private: true, workspaces: ['packages/*'] }),
  )
  await Bun.write(path.join(root, '.vx/workspace.mjs'), 'export default {}\n')
  await Bun.write(path.join(app, 'package.json'), JSON.stringify({ name: 'a' }))
  Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
})
afterEach(() => rm(root, { recursive: true, force: true }))

const lock = async (outputs: object) => {
  await writeFile(
    path.join(app, 'vx.config.mjs'),
    `export default { tasks: { build: { exec: { command: 'true' }, inputs: { files: ['package.json'] },
      outputs: ${JSON.stringify(outputs)}, cache: true } } }\n`,
  )
  return vxSync(root, ['lock'], { bin: BIN, env: { VX_LOCK_REVIEW_FILES: 'false' } })
}

describe('vx lock and outputs behind a link', () => {
  it(
    'a linked folder inside the project is refused, naming the real folder',
    async () => {
      await mkdir(path.join(app, 'real-dist'))
      await symlink('real-dist', path.join(app, 'dist'))
      const r = await lock({ files: ['dist/**'] })
      expect(r.code).not.toBe(0)
      expect(r.text).toContain(
        `a#build: ${app}/dist is a symbolic link to ${app}/real-dist: vx never clears, saves or ` +
          "restores a task's outputs through a link",
      )
      expect(r.text).toContain('Declare "real-dist/**" instead, or remove the link')
      expect(existsSync(path.join(root, '.vx/projects.lock'))).toBe(false)
      expect((await lock({ files: ['real-dist/**'] })).code).toBe(0)
    },
    TIMEOUT,
  )

  it(
    'a folder linked out of the workspace is refused, for root outputs too',
    async () => {
      const outside = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-lock-outside-')))
      try {
        await symlink(outside, path.join(app, 'dist'))
        await symlink(outside, path.join(root, 'shared'))
        const own = await lock({ files: ['dist/**'] })
        expect(own.code).not.toBe(0)
        expect(own.text).toContain(`a#build: ${app}/dist is a symbolic link to ${outside}: `)
        const shared = await lock({ files: [], workspaceFiles: ['shared/**'] })
        expect(shared.code).not.toBe(0)
        expect(shared.text).toContain(`a#build: ${root}/shared is a symbolic link to ${outside}: `)
      } finally {
        await rm(outside, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
})
