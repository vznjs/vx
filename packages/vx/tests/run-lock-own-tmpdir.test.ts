// The run lock was a file under TMPDIR alone: two shells with their own (a
// `nix develop` one, a container on the same folder) ran at once in one
// checkout, one clearing the `dist` the other was filling, and that half was
// saved.
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { BIN, vx } from './helpers/vx.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

it('two runs with their own TMPDIR take turns', async () => {
  const root = await makeWorkspace({ prefix: 'vx-tmpdirs-' })
  try {
    const app = await addProject(root, 'app', {
      config: `export default { tasks: {
        a: { exec: { command: 'touch started; while [ ! -e go ]; do sleep 0.02; done; echo a >> order' }, cache: false },
        b: { exec: { command: 'echo b >> order' }, cache: false },
      } }`,
    })
    expect((await vx(root, ['lock'], { bin: BIN })).code).toBe(0)
    const start = async (
      task: string,
    ): Promise<{ proc: Bun.Subprocess; done: Promise<number> }> => {
      const TMPDIR = path.join(root, `tmp-${task}`)
      await mkdir(TMPDIR)
      const proc = Bun.spawn([process.execPath, BIN, 'run', `app#${task}`], {
        cwd: root,
        env: { ...process.env, CI: '', TMPDIR },
        stdout: 'ignore',
        stderr: 'ignore',
      })
      return { proc, done: proc.exited }
    }
    const first = await start('a')
    while (!existsSync(path.join(app, 'started'))) await Bun.sleep(5)
    const second = await start('b')
    await Bun.sleep(1_500)
    expect(existsSync(path.join(app, 'order'))).toBe(false)
    await writeFile(path.join(app, 'go'), '')
    expect(await Promise.all([first.done, second.done])).toEqual([0, 0])
    expect(await readFile(path.join(app, 'order'), 'utf8')).toBe('a\nb\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)
