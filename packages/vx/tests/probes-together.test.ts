// The `inputs.runtime` commands of different tasks run side by side: a cached
// run and a plan asked one project's, then the next one's, and waited for
// their sum.
import { mkdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { existsSync } from 'node:fs'
import { expect, it } from 'bun:test'
import { vx } from './helpers/vx.js'
import { machineParallelism } from '../src/util/index.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

it('a cached run and --dry ask the probes of all tasks at once', async () => {
  const root = await makeWorkspace({ prefix: 'vx-probes-' })
  try {
    // Each probe answers once the other has started, else after its wait.
    const meet = (me: string, other: string): string =>
      `touch ../../${me}; i=0; while [ ! -e ../../${other} ] && [ $i -lt 100 ]; do sleep 0.02; i=$((i+1)); done; [ -e ../../${other} ] && echo v || { touch ../../alone; echo v; }`
    for (const [me, other] of [
      ['a', 'b'],
      ['b', 'a'],
    ] as const)
      await addProject(root, me, {
        config: `export default { tasks: { build: { exec: { command: 'true' },
          inputs: { files: ['src/**'], runtime: [${JSON.stringify(meet(me, other))}] }, outputs: { files: [] }, cache: true } } }`,
        files: { 'src/a': 'a\n' },
      })
    for (const flags of [[], [], ['--dry']]) {
      for (const f of ['a', 'b']) await rm(path.join(root, f), { force: true })
      expect((await vx(root, ['run', 'build', '--all', ...flags])).code).toBe(0)
      expect(existsSync(path.join(root, 'alone'))).toBe(false)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

it('no more of them than the machine has cores', async () => {
  const root = await makeWorkspace({ prefix: 'vx-probes-many-' })
  const lanes = machineParallelism()
  const live = path.join(root, 'live')
  try {
    await mkdir(live)
    for (let i = 0; i < 4 * lanes + 8; i++)
      await addProject(root, `p${i}`, {
        config: `export default { tasks: { build: { exec: { command: 'true' }, outputs: { files: [] }, cache: true,
          inputs: { files: [], runtime: ['touch ${live}/${i}; ls ${live} | wc -l >> ${root}/most; sleep 0.1; rm ${live}/${i}'] } } } }`,
      })
    expect((await vx(root, ['run', 'build', '--all', '--dry'])).code).toBe(0)
    const most = (await readFile(path.join(root, 'most'), 'utf8')).trim().split('\n').map(Number)
    // One more: the key being taken asks its own.
    expect(Math.max(...most)).toBeLessThanOrEqual(lanes + 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)
