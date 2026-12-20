// A sandbox plugin declared or dropped re-keys every sandboxed task (docs/caching.md):
// an entry saved under one sandbox is never replayed under another. Its own
// file: a run of another test's earlier in the process probes the sandbox
// first, and an unavailable one then fails the task before its keys are read.

import { realpathSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { run as coreRun } from '../src/orchestrator/index.js'
import { lock } from './helpers/orchestrator.js'
import { silentLogger } from './helpers/orchestrator-fixture.js'
import { makeWorkspace } from './helpers/workspace.js'

// The lock's bytes named every config a run loads, so the graph memo's
// token stood for the configs with and without the plugin alike: the keys
// of the run before it was declared were read back, the entry saved
// unsandboxed was replayed and the sandbox never judged it.
it('a run keys a sandboxed task apart once the sandbox plugin is declared', async () => {
  const root = realpathSync(await makeWorkspace({ prefix: 'vx-sb-seam-', workspaceFile: false }))
  try {
    const declared = await Bun.file(path.join(root, '.vx/workspace.mjs')).text()
    const files: Record<string, string> = {
      'a/vx.config.mjs': `export default { tasks: { build: { exec: { command: 'cat in.txt > out.txt', sandbox: {} }, inputs: { files: ['in.txt'] }, outputs: { files: ['out.txt'] }, cache: true } } }\n`,
      'a/in.txt': 'in\n',
      'b/vx.config.mjs': `export default { tasks: { build: { dependsOn: ['a#build'], exec: { command: 'echo b > out.txt' }, inputs: { files: ['in.txt'] }, outputs: { files: ['out.txt'] }, cache: true } } }\n`,
      'b/in.txt': 'in\n',
    }
    for (const [rel, text] of Object.entries(files)) await Bun.write(path.join(root, rel), text)
    // `vx lock` refuses exec.sandbox with no plugin: locked with it, then dropped.
    await lock(root)
    await writeFile(path.join(root, '.vx/workspace.mjs'), 'export default {}\n')
    const runAll = async () => {
      const fx = { root, log: [] as string[], err: [] as string[] }
      const r = await coreRun({ cwd: root, tasks: ['a#build', 'b#build'], log: silentLogger(fx) })
      return Object.fromEntries(r.outcomes.map((o) => [o.node.id, o.status]))
    }
    expect(await runAll()).toEqual({ 'a#build': 'success', 'b#build': 'success' })
    expect(await runAll()).toEqual({ 'a#build': 'cache-hit', 'b#build': 'cache-hit' })
    await writeFile(path.join(root, '.vx/workspace.mjs'), declared)
    expect((await runAll())['a#build']).not.toBe('cache-hit')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
