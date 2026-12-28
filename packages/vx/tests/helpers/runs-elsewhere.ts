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
