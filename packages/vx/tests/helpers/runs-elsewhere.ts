import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { CORE_INDEX } from './core-index.js'
import { root } from './kept-shared-dist.js'

/** `task` runs on another machine from here on. */
export async function runsElsewhere(task: string): Promise<void> {
  await writeFile(
    path.join(root, '.vx/elsewhere.mjs'),
    `import { definePlugin } from '${CORE_INDEX}'
export default definePlugin({ dir: '${root}', dirname: '${root}' }, { executor: () => ({
  name: 'elsewhere',
  accepts: (task) => task.taskId.endsWith('#${task}'),
  async execute(req) {
    const p = Bun.spawn(['sh', '-c', req.command], { cwd: req.cwd, env: req.env, stdout: 'ignore' })
    return { exitCode: await p.exited, durationMs: 1, stdout: '', stderr: '', violations: [] }
  },
}) })`,
  )
  await writeFile(
    path.join(root, '.vx/workspace.mjs'),
    `import elsewhere from './elsewhere.mjs'
export default { plugins: [elsewhere], run: { rules: { exclusiveOutputs: false } } }`,
  )
}

/**
 * All tasks run on a worker from here on, but while there is a file `.vx/here`: each in a fresh
 * folder without `dist` (but `use`), and what it made is laid here.
 */
export async function runsOnWorker(): Promise<void> {
  await writeFile(
    path.join(root, '.vx/worker.mjs'),
    `import { cpSync, existsSync, mkdtempSync } from 'node:fs'
import path from 'node:path'
import { definePlugin } from '${CORE_INDEX}'
export default definePlugin({ dir: '${root}', dirname: '${root}' }, { executor: (ctx) => ({
  name: 'worker',
  capabilities: { remote: true },
  accepts: () => !existsSync('${root}/.vx/here'),
  async execute(req) {
    const at = mkdtempSync('${root}/.vx/worker-')
    cpSync(req.cwd, at, { recursive: true, filter: (f) => path.basename(f) !== 'dist' || req.taskId.endsWith('#use') })
    const p = Bun.spawn(['sh', '-c', req.command], { cwd: at, env: req.env, stdout: 'ignore' })
    const exitCode = await p.exited
    const key = Bun.hash(at).toString(16).padStart(16, '0')
    const task = (projectDir) => ({ id: req.taskId, projectDir, command: req.command, outputs: req.outputs })
    await ctx.artifacts.save(key, task(at), { output: [], durationMs: 1 })
    await ctx.artifacts.restore(key, { ...task(req.cwd), keep: req.keepOutputs, upstreamHolds: req.upstreamHolds })
    return { exitCode, durationMs: 1, stdout: '', stderr: '', violations: [] }
  },
}) })`,
  )
  await writeFile(
    path.join(root, '.vx/workspace.mjs'),
    `import worker from './worker.mjs'
export default { plugins: [worker], run: { rules: { exclusiveOutputs: false } } }`,
  )
}
