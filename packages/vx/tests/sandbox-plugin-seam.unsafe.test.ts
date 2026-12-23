// exec.sandbox is core config; running it is a sandbox plugin's. Core
// knows no plugin (M 2026-12-20): with none declared, `vx lock` refuses a
// task that sets exec.sandbox (M 16:50), naming no plugin; a lock taken
// before the plugin left still runs the task as written.

import { existsSync, realpathSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { collectInfo, run as coreRun } from '../src/orchestrator/index.js'
import { lock } from './helpers/orchestrator.js'
import { silentLogger } from './helpers/orchestrator-fixture.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { makeWorkspace } from './helpers/workspace.js'

const available = await sandboxAvailable('sandbox plugin seam test')

describe('exec.sandbox with no sandbox plugin', () => {
  let root: string
  beforeEach(async () => {
    root = realpathSync(await makeWorkspace({ prefix: 'vx-sb-seam-', workspaceFile: false }))
    // No write grant: sandboxed, the write is refused.
    await writeFile(
      path.join(root, 'vx.config.mjs'),
      `export default { tasks: { t: { exec: { command: 'echo x > wrote.txt', sandbox: {} } } } }\n`,
    )
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  const bare = () => writeFile(path.join(root, '.vx/workspace.mjs'), 'export default {}\n')
  const runT = async () => {
    const fx = { root, log: [] as string[], err: [] as string[] }
    const r = await coreRun({ cwd: root, tasks: ['//#t'], log: silentLogger(fx) })
    return { status: r.outcomes.map((o) => o.status), said: [...fx.log, ...fx.err].join('\n') }
  }

  it('is refused by vx lock, naming the task and no plugin', async () => {
    await bare()
    const refused = await lock(root).then(
      () => '',
      (e: Error) => e.message,
    )
    expect(refused).toContain(
      '//#t set exec.sandbox, but no plugin in .vx/workspace.ts runs a sandbox: declare one in plugins, or remove exec.sandbox',
    )
  })

  it('runs as written when the plugin left after the lock was taken', async () => {
    await lock(root)
    await bare()
    expect((await runT()).status).toEqual(['success'])
    expect(existsSync(path.join(root, 'wrote.txt'))).toBe(true)
  })

  it.skipIf(!available)('CONTROL: with the plugin declared the write is refused', async () => {
    await lock(root)
    const r = await runT()
    expect(r.status).toEqual(['failed'])
    expect(existsSync(path.join(root, 'wrote.txt'))).toBe(false)
  })

  // One script, two workspaces: the second one's load took the first's away.
  it.skipIf(!available)('leaves a workspace that has one its own', async () => {
    const boxed = realpathSync(await makeWorkspace({ prefix: 'vx-sb-two-', workspaceFile: false }))
    try {
      await writeFile(
        path.join(boxed, 'vx.config.mjs'),
        `export default { tasks: {
  first: { exec: { command: 'touch up; until [ -e go ]; do sleep 0.02; done' } },
  t: { dependsOn: ['first'], exec: { command: 'echo x > wrote.txt', sandbox: {} } },
} }\n`,
      )
      await lock(boxed)
      await lock(root)
      await bare()
      const fx = { root: boxed, log: [] as string[], err: [] as string[] }
      const beside = coreRun({ cwd: boxed, tasks: ['//#t'], log: silentLogger(fx) })
      for (let i = 0; i < 400 && !existsSync(path.join(boxed, 'up')); i++) await Bun.sleep(20)
      expect((await runT()).status).toEqual(['success'])
      await writeFile(path.join(boxed, 'go'), '')
      const ended = (await beside).outcomes.map((o) => [o.node.id, o.status])
      expect(Object.fromEntries(ended)).toEqual({ '//#first': 'success', '//#t': 'failed' })
      expect([...fx.log, ...fx.err].join('\n')).not.toContain('no sandbox plugin')
      expect(existsSync(path.join(boxed, 'wrote.txt'))).toBe(false)
      const refused = await lock(root).then(
        () => '',
        (e: Error) => e.message,
      )
      expect(refused).toContain('no plugin in .vx/workspace.ts runs a sandbox')
      const info = (await collectInfo(root)).sandbox
      expect([info.plugin, info.available]).toEqual([false, false])
    } finally {
      await rm(boxed, { recursive: true, force: true })
    }
  })
})
