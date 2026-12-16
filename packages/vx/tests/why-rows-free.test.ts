// `vx why` record-keeping costs a run no work of its own (M 2026-12-16: "We
// never slow down for analytics"). A no-op task's key rows were taken by a
// second derivation of its key the run awaited before its end; they now
// come from the derivation the key needs anyway. Counted through
// VX_DEBUG_TIMING's `task hash` span: one derivation per task.

import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { vx as spawnVx } from './helpers/vx.js'

const vx = (root: string, args: string[]) => spawnVx(root, args, { env: { VX_DEBUG_TIMING: '1' } })

const hashCount = (out: string): number => {
  const m = /^\s*task hash\s+\S+\s+(\d+)$/m.exec(out)
  if (m === null) throw new Error(`no task hash span in:\n${out}`)
  return Number(m[1])
}

describe('a no-op task key is derived once, its rows kept', () => {
  let root: string
  beforeEach(async () => {
    root = await makeWorkspace({ prefix: 'vx-why-rows-free-' })
    for (const name of ['a', 'b', 'c'])
      await addProject(root, name, {
        files: { 'fx/f.txt': name },
        config: `
          export default { tasks: {
            fixtures: { inputs: { files: ['fx/**'] } },
            build: {
              dependsOn: ['fixtures'],
              exec: { command: 'true' },
              inputs: { files: ['package.json'] }, outputs: { files: [] }, cache: true,
            },
          } }
        `,
      })
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('takes the rows from the one derivation, and `vx why` names the file', async () => {
    const cold = await vx(root, ['run', 'build', '--all'])
    expect(cold.code).toBe(0)
    // Three builds and three no-op tasks: six keys, each derived once.
    expect(hashCount(cold.out + cold.err)).toBe(6)
    await writeFile(path.join(root, 'packages', 'b', 'fx', 'f.txt'), 'moved')
    const again = await vx(root, ['run', 'build', '--all'])
    expect(again.code).toBe(0)
    const why = await vx(root, ['why', 'b#build'])
    expect(why.out).toContain('b#build ← b#fixtures ← file packages/b/fx/f.txt')
  }, 30_000)
})
