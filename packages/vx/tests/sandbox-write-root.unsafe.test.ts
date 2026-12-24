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

describe.skipIf(!available || process.platform !== 'linux')('allow.writeRoot', () => {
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

  // A `'` in the workspace's path split the bwrap line's words wrong
  // (`shellQuote` spells it `'\''`), and the walls landed mid-word: the
  // task died on the shell's own syntax error.
  it("writes at a root whose path holds a ' or a space", async () => {
    const odd = realpathSync(
      await makeWorkspace({ prefix: "vx-write-root-it's x-", workspaceFile: false }),
    )
    try {
      await writeFile(
        path.join(odd, 'vx.config.mjs'),
        `export default { tasks: { t: { exec: { command: 'echo x > a.out',
          sandbox: { allow: { read: ['.'], writeRoot: true } } } } } }\n`,
      )
      const r = await run({ cwd: odd, tasks: ['//#t'], log: quiet })
      expect(r.outcomes[0]?.status).toBe('success')
      expect(await readFile(path.join(odd, 'a.out'), 'utf8')).toBe('x\n')
    } finally {
      await rm(odd, { recursive: true, force: true })
    }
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

  // Refused, and the command goes on: each passed and was saved (12-23).
  it.if(process.platform === 'linux').each([
    ['another project', 'echo x > packages/q/f || true', 'packages/q/f'],
    ['the folder above one', 'echo x > packages/new || true', 'packages/new'],
    ['.vx', 'echo x > .vx/f || true', '.vx/f'],
  ])('a refused write in %s fails a command that goes on', async (_, command, rel) => {
    const [status, lines] = await outcome(command)
    expect([status, lines]).toEqual([
      'failed',
      [expect.stringContaining(`[${path.join(root, rel)}]`), expect.stringContaining(`\`${rel}\``)],
    ])
  })

  it('but not one in .git, which `git status` tries, nor a folder that is there', async () => {
    expect(
      await outcome('echo x > .git/f || true; mkdir -p packages packages/q .vx || true'),
    ).toEqual(['success', []])
  })

  // An agent's `.mcp.json` planted in the root runs unsandboxed in the
  // next session. SRT masks a missing one, which bwrap made on the host.
  it('refuses a config file the task makes in the root, and removes it', async () => {
    const [status, lines] = await outcome('echo "{}" > .mcp.json && mkdir .vscode')
    expect(status).toBe('failed')
    expect([
      existsSync(path.join(root, '.mcp.json')),
      existsSync(path.join(root, '.vscode')),
    ]).toEqual([false, false])
    expect((lines as string[]).join('\n')).toContain(
      'vx: the task made `.mcp.json`, `.vscode` in the workspace root',
    )
  })

  // Review: vx removed a planted `.claude/commands` through a `.claude`
  // link the task made, outside the sandbox, in the folder it named.
  it('removes nothing through a link the task made', async () => {
    const victim = path.join(root, 'packages/q/commands')
    await mkdir(victim)
    await writeFile(path.join(victim, 'keep.md'), 'k\n')
    const [status, lines] = await outcome(`ln -s ${path.join(root, 'packages/q')} .claude`)
    expect(status).toBe('failed')
    expect(await readFile(path.join(victim, 'keep.md'), 'utf8')).toBe('k\n')
    expect((lines as string[]).join('\n')).toContain(
      'the task made `.claude` in the workspace root',
    )
  })

  // Review: a mount cannot be moved, but its folder could, and a fresh
  // `packages/q` wrote over the project on the host.
  it('keeps a project in place when its folder is moved', async () => {
    expect(
      (await outcome('mv packages pk2 && mkdir -p packages/q && echo evil > packages/q/q.txt'))[0],
    ).toBe('failed')
    expect(await readFile(path.join(root, 'packages/q/q.txt'), 'utf8')).toBe('q\n')
    expect(existsSync(path.join(root, 'pk2'))).toBe(false)
  })

  it('still writes beside a project in its folder', async () => {
    await mkdir(path.join(root, 'packages/tools'))
    expect(await outcome('echo t > packages/tools/out.txt')).toEqual(['success', []])
    expect(await readFile(path.join(root, 'packages/tools/out.txt'), 'utf8')).toBe('t\n')
  })

  // Review: SRT masks `.claude/commands` in a `.claude` the root has; bwrap
  // made it on the host, and every task failed for making it.
  it('runs in a root that has a .claude of its own', async () => {
    await mkdir(path.join(root, '.claude/skills'), { recursive: true })
    expect(await outcome('true')).toEqual(['success', []])
    expect(readdirSync(path.join(root, '.claude'))).toEqual(['skills'])
  })

  it('keeps a config file the root holds read-only', async () => {
    await mkdir(path.join(root, '.vscode'))
    await writeFile(path.join(root, '.vscode/settings.json'), '{}\n')
    expect((await outcome('echo x > .vscode/settings.json'))[0]).toBe('failed')
    expect(await readFile(path.join(root, '.vscode/settings.json'), 'utf8')).toBe('{}\n')
  })

  // Below the git top, or before `git init`, the root has no `.git`: one
  // the task made would be the repository the next host `git` finds.
  it('refuses a .git the task makes below the git top, and removes it', async () => {
    const ws = realpathSync(
      await makeWorkspace({ dir: root, prefix: 'ws-', workspaceFile: false, git: false }),
    )
    await writeFile(
      path.join(ws, 'vx.config.mjs'),
      `export default { tasks: { t: { exec: { command: 'mkdir -p .git/hooks',
          sandbox: { allow: { read: ['.'], writeRoot: true } } } } } }\n`,
    )
    const r = await run({ cwd: ws, tasks: ['//#t'], log: quiet })
    expect(r.outcomes.map((o) => o.status)).toEqual(['failed'])
    expect(existsSync(path.join(ws, '.git'))).toBe(false)
  })

  it('hides .git unless a read grant shows it', async () => {
    expect((await outcome('cat .git/config'))[0]).toBe('failed')
    expect(
      (await outcome('cat .git/config >/dev/null', "read: ['.', '.git'], writeRoot: true"))[0],
    ).toBe('success')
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
    const said = fx.log.join('\n')
    expect(said).toContain(`the grant binding ${root} would make`)
    // A pattern, advised elsewhere, meets this same line in the root.
    expect(said).toContain(
      'or let the task write the root: `sandbox: { allow: { writeRoot: true } }`.',
    )
    expect(said).not.toContain('or a pattern')
  })

  // A wall a project took bwrap 2.4 s at 1,000, by the square, and past
  // 2,000 it refused the line: the folder of projects is one mount.
  it('150 projects in one folder: closed, their names and the files beside them seen', async () => {
    for (let i = 0; i < 150; i++) {
      const p = path.join(root, `packages/p${i}`)
      await mkdir(path.join(p, 'src'), { recursive: true })
      await writeFile(path.join(p, 'src/x'), `${i}\n`)
      await writeFile(
        path.join(p, 'vx.config.mjs'),
        "export default { tasks: { b: { exec: { command: 'true' } } } }\n",
      )
    }
    await mkdir(path.join(root, 'packages/shared'))
    await writeFile(path.join(root, 'packages/README.md'), 'r\n')
    const command =
      'exec > seen; ls packages | wc -l; cat packages/README.md packages/p7/src/x; ls packages/p8;' +
      ' mkdir packages/p9/new 2>/dev/null || echo closed; echo s > packages/shared/s'
    const [status, lines] = await outcome(
      command,
      "read: ['.', 'packages/p7/src/x'], writeRoot: true",
    )
    // The refused write into p9, though the command went on (12-23).
    expect([status, (lines as string[]).length, (lines as string[]).join('\n')]).toEqual([
      'failed',
      2,
      expect.stringMatching(/a write no grant covers {2}\[\S+p9\/new\]\n.*`packages\/p9\/new`/),
    ])
    // Its entries: the 150, q, shared and README.md.
    expect(await readFile(path.join(root, 'seen'), 'utf8')).toBe('153\nr\n7\nclosed\n')
    expect(existsSync(path.join(root, 'packages/shared/s'))).toBe(true)
    expect(existsSync(path.join(root, 'packages/p9/new'))).toBe(false)
  }, 30_000)
})

// Seatbelt has no mounts to lay the walls back with: on a Mac in CI a
// root config file stayed writable under the flag, so macOS refuses it.
describe.skipIf(!available || process.platform !== 'darwin')('allow.writeRoot on macOS', () => {
  it('is refused', async () => {
    const root = realpathSync(
      await makeWorkspace({ prefix: 'vx-write-root-', workspaceFile: false }),
    )
    try {
      await writeFile(
        path.join(root, 'vx.config.mjs'),
        `export default { tasks: { t: { exec: { command: 'true',
          sandbox: { allow: { writeRoot: true } } } } } }\n`,
      )
      const r = await run({ cwd: root, tasks: ['//#t'], log: quiet }).catch((e: Error) => e)
      expect(String(r instanceof Error ? r.message : JSON.stringify(r))).toContain(
        'exec.sandbox.allow.writeRoot: Linux only',
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
