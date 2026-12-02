// The release binary starts with JSC's tier-up thresholds scaled
// (`--compile-jit-policy=16`); the local executor's first spawn puts the
// normal policy back, once: kept scaled, a 1,000-project `--force` run lost
// 13 % of its wall time (2026-12-02). In a process of its own: the flag is
// per process, and another file of a shard may have spawned first.
import path from 'node:path'
import { expect, it } from 'bun:test'

const EXECUTOR = path.resolve(import.meta.dir, '..', 'src', 'orchestrator', 'local-executor.ts')

it('restores the normal JIT policy at the first spawn, and only then', () => {
  const script = `
const calls = []
Bun.unsafe.setJITPolicy = (n) => calls.push(n)
const { localExecutor } = await import(${JSON.stringify(EXECUTOR)})
const req = {
  taskId: 'a#t', workspaceRoot: '/', outputs: { files: [], workspaceFiles: [] },
  command: 'true', forwardArgs: [], cwd: '/', env: process.env, envDefine: {},
  capture: { stdout: true, stderr: true }, onStdout: () => {}, onStderr: () => {},
}
const before = calls.length
const codes = [(await localExecutor().execute(req)).exitCode, (await localExecutor().execute(req)).exitCode]
console.log(JSON.stringify({ before, codes, calls }))
`
  const p = Bun.spawnSync({ cmd: [process.execPath, '-e', script], stderr: 'pipe' })
  expect(p.stderr.toString()).toBe('')
  expect(JSON.parse(p.stdout.toString())).toEqual({ before: 0, codes: [0, 0], calls: [1] })
})
