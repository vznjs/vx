// The release binary starts with JSC's tier-up thresholds scaled
// (`--compile-jit-policy=16`); the local executor's first spawn puts the
// normal policy back, once: kept scaled, a 1,000-project `--force` run lost
// 13 % of its wall time (2026-12-02).
import { expect, it, spyOn } from 'bun:test'
import { localExecutor } from '../src/orchestrator/local-executor.js'

const request = () => ({
  taskId: 'a#t',
  workspaceRoot: '/',
  outputs: { files: [], workspaceFiles: [] },
  command: 'true',
  forwardArgs: [],
  cwd: '/',
  env: process.env,
  envDefine: {},
  capture: { stdout: true, stderr: true },
  onStdout: () => {},
  onStderr: () => {},
})

it('restores the normal JIT policy at the first spawn, and only then', async () => {
  const policy = spyOn(Bun.unsafe, 'setJITPolicy')
  try {
    const executor = localExecutor()
    expect(policy).not.toHaveBeenCalled()
    expect((await executor.execute(request())).exitCode).toBe(0)
    expect((await localExecutor().execute(request())).exitCode).toBe(0)
    expect(policy.mock.calls).toEqual([[1]])
  } finally {
    policy.mockRestore()
  }
})
