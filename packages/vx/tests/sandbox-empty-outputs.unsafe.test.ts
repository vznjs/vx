// A sandboxed task's missing-output failure names what the sandbox let it
// do instead (attempt.ts `outputsMissing`); one with no write grant over
// its outputs is refused before it runs (sandbox-grants.unsafe.test.ts). Unsafe: it runs a sandbox, which cannot nest
// inside a sandboxed shard (A-24).

import { rm } from 'node:fs/promises'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { run } from './helpers/orchestrator.js'
import type { Logger } from '../src/report/index.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const available = await sandboxAvailable('sandbox empty-outputs test')

describe.skipIf(!available)('the missing-output failure of a sandboxed task', () => {
  let root: string
  beforeEach(async () => {
    root = await makeWorkspace({ prefix: 'vx-sb-empty-' })
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const warnings = async (write: string, read = "['.']", command = 'true'): Promise<string[]> => {
    await addProject(root, 'app', {
      files: { 'src/a.txt': 'a' },
      config: `export default { tasks: { build: {
        exec: { command: '${command}', sandbox: { allow: { read: ${read}${write} } } },
        inputs: { files: ['src/**'] }, outputs: { files: ['build/**'] }, cache: true,
      } } }`,
    })
    const lines: string[] = []
    const log = new Proxy(
      {},
      {
        get: (_, k) => (k === 'warn' ? (l: string) => lines.push(l.trim()) : () => undefined),
      },
    ) as Logger
    expect((await run({ cwd: root, tasks: ['build'], log, handleSignals: false })).ok).toBe(false)
    return lines.filter((l) => l.includes('matched no files'))
  }

  it('control: with a write grant, the unsandboxed line', async () => {
    expect(await warnings(", write: ['build']")).toEqual([
      '[vx] app#build: outputs matched no files (build/**) — the command exited 0 but never wrote it, so the task fails and nothing is cached: write it, or fix the pattern — it wrote none of its outputs: one written only sometimes (test coverage, written only with coverage on) cannot be declared, so drop it from outputs or run the command so it writes it',
    ])
  })

  // `build/**` declared, `dist/` written: the line said it "wrote none of
  // its outputs" and to drop it, though the sandbox let it write `dist/`.
  it('names what it wrote under its grants instead', async () => {
    const cmd = 'mkdir -p dist && cp src/a.txt dist/a.js'
    const said =
      '[vx] app#build: outputs matched no files (build/**) — the command exited 0 but never wrote it, so the task fails and nothing is cached: write it, or fix the pattern — it wrote dist/a.js under its write grants: if that is its output, declare it in outputs'
    const sometimes =
      ' — it wrote none of its outputs: one written only sometimes (test coverage, written only with coverage on) cannot be declared, so drop it from outputs or run the command so it writes it'
    expect(await warnings(", write: ['build', 'dist/']", "['.']", cmd)).toEqual([said + sometimes])
    // A glob grant is walked from its folder.
    expect(await warnings(", write: ['build', 'dist/**']", "['.']", cmd)).toEqual([
      said + sometimes,
    ])
    // CONTROL: a cache under node_modules is no output to name.
    expect(
      await warnings(
        ", write: ['build', 'node_modules/.c/']",
        "['.']",
        'mkdir -p node_modules/.c && echo > node_modules/.c/x',
      ),
    ).toEqual([said.replace(/ — it wrote dist.*$/, '') + sometimes])
  })

  // `tsc -b` granted only its tsconfig.json (the previous run's fix line)
  // listed no source, wrote nothing and exited 0: the line spoke of
  // outputs written only sometimes, never of the folder it could not list.
  it('with no read of the project folder, the line says the command saw only its grants', async () => {
    expect(await warnings(", write: ['build']", "['src/a.txt']")).toEqual([
      "[vx] app#build: outputs matched no files (build/**) — the command exited 0 but never wrote it, so the task fails and nothing is cached: write it, or fix the pattern — the sandbox grants no read of the project's folder, only what exec.sandbox.allow.read names, so a command that lists it (a build's include, a test runner) found nothing else: grant read: ['.'], or what it lists",
    ])
  })

  // The file beside it is `types`', which declares it: the advice gave two
  // tasks one output, and `vx lock` refuses that.
  it('names no file another task declares', async () => {
    const task = (command: string, write: string, outputs: string) => ({
      exec: { command, sandbox: { allow: { read: ['src/'], write: [write] } } },
      inputs: { files: ['src/**'] },
      outputs: { files: [outputs] },
    })
    const tasks = {
      types: task(
        'mkdir -p dist/types; cp src/a.txt dist/types/i.d.ts',
        'dist/types/',
        'dist/types',
      ),
      js: { ...task('true', 'dist/', 'dist/js/**'), dependsOn: ['types'] },
    }
    await addProject(root, 'app', {
      files: { 'src/a.txt': 'a' },
      config: `export default ${JSON.stringify({ tasks })}`,
    })
    const lines: string[] = []
    const warn = (l: string) => lines.push(l)
    const log = new Proxy({}, { get: (_, k) => (k === 'warn' ? warn : () => undefined) }) as Logger
    await run({ cwd: root, tasks: ['js'], log, handleSignals: false })
    const said = lines.filter((l) => l.includes('matched no files')).join()
    expect([said.includes('app#js'), said.includes('it wrote dist')]).toEqual([true, false])
  })
})
