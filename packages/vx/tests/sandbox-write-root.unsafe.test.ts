// `allow.writeRoot` (M, 2026-12-10): a root project's `make` writes its
// objects beside its sources, at the git top, and no write grant could
// say so: every grant there binds the root, which holds `.git`. The flag
// binds the root writable; `.git`, `.vx`, vx's cache and the other
// projects stay read-only, and with no flag the grant is refused as before.

import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { run } from './helpers/orchestrator.js'
import { silentLogger } from './helpers/orchestrator-fixture.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { makeWorkspace } from './helpers/workspace.js'

const available = await sandboxAvailable('sandbox write root test')
const quiet = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }

describe.skipIf(!available)('allow.writeRoot', () => {
  let root: string
  beforeEach(async () => {
    root = realpathSync(await makeWorkspace({ prefix: 'vx-write-root-', workspaceFile: false }))
    await mkdir(path.join(root, 'src'))
    await writeFile(path.join(root, 'src/a.c'), 'int a;\n')
    await mkdir(path.join(root, 'packages/q'), { recursive: true })
    await writeFile(path.join(root, 'packages/q/q.txt'), 'q\n')
    await writeFile(
      path.join(root, 'packages/q/vx.config.mjs'),
      `export default { tasks: { b: { exec: { command: 'mkdir -p dist && echo built > dist/q.txt' },
        inputs: { files: [] }, outputs: { files: ['dist/**'] } } } }\n`,
    )
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  const outcome = async (command: string, allow = "read: ['.'], writeRoot: true", deps = '') => {
    await writeFile(
      path.join(root, 'vx.config.mjs'),
      `export default { tasks: { t: { exec: { command: ${JSON.stringify(command)},
        sandbox: { allow: { ${allow} } } }${deps} } } }\n`,
    )
    const r = await run({ cwd: root, tasks: ['//#t'], log: quiet })
    const o = r.outcomes.find((x) => x.node.id === '//#t')
    return [o?.status, o?.sandbox?.lines ?? []]
  }

  it('writes beside the sources and at the root', async () => {
    expect(
      await outcome('cc_stub() { cat "$1" > "$2"; }; cc_stub src/a.c src/a.o && echo x > a.out'),
    ).toEqual(['success', []])
    expect(await readFile(path.join(root, 'src/a.o'), 'utf8')).toBe('int a;\n')
    expect(await readFile(path.join(root, 'a.out'), 'utf8')).toBe('x\n')
  })

  it.each([
    ['.git', '.git/vx-planted'],
    ['.vx', '.vx/vx-planted'],
    ['another project', 'packages/q/vx-planted'],
  ])('keeps %s read-only, and a failed task names the write', async (_, rel) => {
    const [status, lines] = await outcome(`echo x > ${rel}`)
    expect(status).toBe('failed')
    expect(existsSync(path.join(root, rel))).toBe(false)
    // macOS: seatbelt's own refusal; the note is the Linux observer's.
    if (process.platform === 'linux')
      expect((lines as string[]).join('\n')).toContain(
        `the task tried to write \`${rel}\`, which the sandbox keeps read-only under \`allow.writeRoot\``,
      )
  })

  it('hides another project from a read', async () => {
    expect((await outcome('cat packages/q/q.txt'))[0]).toBe('failed')
  })

  it('shows a dependency’s outputs in another project', async () => {
    expect(
      await outcome(
        'grep -q built packages/q/dist/q.txt',
        "read: ['.'], writeRoot: true",
        ", dependsOn: ['packages/q#b'], inputs: { files: ['src/**'] }",
      ),
    ).toEqual(['success', []])
  })

  // bwrap made each config file SRT masks and the root lacks (`.bashrc`,
  // `.vscode`) on the host to mount over: they came and went in the
  // user's folder with every task.
  it('makes no mask stubs in the root', async () => {
    const before = [...readdirSync(root), 'vx.config.mjs', 'seen.txt']
    expect(await outcome('ls -A > seen.txt')).toEqual(['success', []])
    const seen = (await readFile(path.join(root, 'seen.txt'), 'utf8')).trim().split('\n')
    expect(seen.filter((n) => !before.includes(n))).toEqual([])
    expect(readdirSync(root).filter((n) => !before.includes(n))).toEqual([])
  })

  it('only in the root’s own project', async () => {
    await writeFile(
      path.join(root, 'packages/q/vx.config.mjs'),
      `export default { tasks: { b: { exec: { command: 'true',
        sandbox: { allow: { writeRoot: true } } } } } }\n`,
    )
    const r = await run({ cwd: root, tasks: ['packages/q#b'], log: quiet }).catch((e: Error) => e)
    expect(String(r instanceof Error ? r.message : JSON.stringify(r))).toContain(
      "exec.sandbox.allow.writeRoot: only a task of the workspace root's own project may write there",
    )
  })

  it('CONTROL: without it, a grant of the root is refused', async () => {
    await writeFile(
      path.join(root, 'vx.config.mjs'),
      `export default { tasks: { t: { exec: { command: 'true',
        sandbox: { allow: { read: ['.'], write: ['.'] } } } } } }\n`,
    )
    const fx = { root, log: [] as string[], err: [] as string[] }
    const r = await run({ cwd: root, tasks: ['//#t'], log: silentLogger(fx) })
    expect(r.outcomes.map((o) => o.status)).toEqual(['failed'])
    expect(fx.log.join('\n')).toContain(`the grant binding ${root} would make`)
  })
})
