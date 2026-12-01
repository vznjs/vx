// `vx last --log` of a server that failed: one that exited before ready, or
// died after it, kept no output, and the notice blamed the 50-run window.
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, beforeAll, expect, it } from 'bun:test'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')

let root: string
const vx = (...args: string[]) => {
  const p = Bun.spawnSync({ cmd: [process.execPath, BIN, ...args], cwd: root })
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() }
}

beforeAll(async () => {
  root = await makeWorkspace({ prefix: 'vx-last-log-server-' })
  await addProject(
    root,
    'a',
    `export default { tasks: {
  early: { exec: { command: 'echo starting; echo bad-port >&2; exit 3', persistent: { readyWhen: 'up' } } },
  late: { exec: { command: 'echo up; sleep 0.2; echo crashed >&2; exit 5', persistent: { readyWhen: 'up' } } },
} }
`,
  )
  expect(vx('run', 'a#early').code).toBe(1)
  expect(vx('run', 'a#late').code).not.toBe(0)
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

it('a server that exited before ready keeps what it wrote', () => {
  expect(vx('last', '--log', 'a#early')).toEqual({
    code: 0,
    out: 'starting\nbad-port\n[vx] a#early: not ready: exited (exit 3) before a line matched readyWhen /up/\n',
    err: '',
  })
})

it('a server that died after ready keeps what it wrote', () => {
  expect(vx('last', '--log', 'a#late')).toEqual({ code: 0, out: 'up\ncrashed\n', err: '' })
})
