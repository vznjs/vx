// A sandboxed task runs on a `@vzn/vx-dte` worker inside the worker's own
// sandbox (`capabilities.sandbox`, `hostRun`): its writes land there and
// come back, and a read outside its grants fails it with the violation in
// this checkout's paths. Unsafe: it runs a sandbox, which cannot nest inside
// a sandboxed shard (A-24).

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { SANDBOX_INDEX } from './helpers/core-index.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { BIN } from './helpers/vx.js'

const available = await sandboxAvailable('dte sandbox test')
const DTE = path.resolve(import.meta.dir, '../../vx-dte/src/index.ts')
const LOCAL = path.resolve(import.meta.dir, '../../vx-dte/tests/local-adapter.ts')
const RELAY = path.resolve(import.meta.dir, '../../vx-dte-server/src/index.ts')

describe.skipIf(!available)('a sandboxed task on a worker', () => {
  let root = ''
  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-sb-'))
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'ws', private: true }),
      '.gitignore': 'out\nstamp\nraw.txt\nstray.txt\nres.txt\nfolder\n.vx/cache\n',
      '.vx/workspace.mjs': `import { dte } from ${JSON.stringify(DTE)}
import { local } from ${JSON.stringify(LOCAL)}
import { sandbox } from ${JSON.stringify(SANDBOX_INDEX)}
export default { plugins: [sandbox(), dte({ workers: { linux: { machines: { small: { max: 1, cpu: 2, memory: '1GB' } } } }, adapter: local() })] }
`,
      'secret/s.txt': 'secret\n',
      'secret/vx.config.mjs': `export default { name: 'secret', tasks: {} }\n`,
      // Passes with a note: it looks into a folder it was not granted.
      'n/src/spec': 'new\n',
      'n/gen/client': 'old\n',
      'n/vx.config.mjs': `export default { name: 'n', tasks: {
  gen: {
    exec: { command: 'ls ../secret >/dev/null 2>&1; cat src/spec > gen/client', sandbox: { allow: { read: ['src/', 'gen/'], write: ['gen/'] } } },
    inputs: { files: ['src/**'] },
    outputs: { files: ['gen/**'] },
    cache: true,
  },
  use: {
    exec: { command: 'read w < gen/client && echo "client:$w"', sandbox: { allow: { read: ['.'] } } },
    dependsOn: ['gen'],
  },
} }
`,
      // Reads the home's ssh key, which every sandbox denies.
      'k/vx.config.mjs': `export default { name: 'k', tasks: {
  key: { exec: { command: 'cat "$HOME/.ssh/id"', sandbox: {} } },
} }
`,
      // Reads a dependency's output in another project: the worker lists
      // it for the sandbox itself, once it is restored there.
      'b/vx.config.mjs': `export default { name: 'b', tasks: {
  use: {
    exec: { command: 'read w < ../a/out/where.txt && echo "got:$w"', sandbox: { allow: { read: ['.'] } } },
    dependsOn: ['a#gen'],
  },
  // Uncached, after an uncached task: \`a#raw\` is done once it ran, and
  // its file comes to this checkout while this one runs.
  after: {
    exec: { command: 'read w < ../a/raw.txt && echo "after:$w"', sandbox: { allow: { read: ['.', '../a/raw.txt'] } } },
    dependsOn: ['a#raw'],
  },
  blind: {
    exec: { command: 'read w < ../a/out/where.txt && echo "got:$w"', sandbox: { allow: { read: ['.'] } } },
  },
} }
`,
      'a/vx.config.mjs': `export default { name: 'a', tasks: {
  gen: {
    exec: { command: 'mkdir -p out && pwd > out/where.txt', sandbox: { allow: { read: ['.'], write: ['out/'] } } },
    inputs: { files: ['vx.config.mjs'] },
    outputs: { files: ['out/**'] },
    cache: true,
  },
  raw: {
    exec: { command: 'sleep 0.2; echo RAW > raw.txt', sandbox: { allow: { read: ['.'], write: ['raw.txt'] } } },
    outputs: { files: ['raw.txt'] },
  },
  stamp: {
    exec: { command: 'sleep 0.1; : > stamp', sandbox: { allow: { read: ['.'], write: ['stamp'] } } },
    inputs: { files: ['vx.config.mjs'] },
    outputs: { files: ['stamp'] },
    cache: true,
  },
  slow: { exec: { command: 'sleep 5', timeout: '1s' } },
  none: { exec: { command: 'true' }, outputs: { files: ['cov/'] } },
  asfile: { exec: { command: 'echo x > folder' }, outputs: { files: ['folder/'] } },
  stray: {
    exec: { command: 'echo x > stray.txt; exit 0', sandbox: { allow: { read: ['.'], write: ['res.txt'] } } },
  },
  peek: {
    exec: { command: 'cat ../secret/s.txt', sandbox: { allow: { read: ['.'] } } },
    inputs: { files: ['vx.config.mjs'] },
    outputs: { files: [] },
    cache: true,
  },
} }
`,
    }
    for (const [rel, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, rel)), { recursive: true })
      await writeFile(path.join(root, rel), text)
    }
    const git = (...a: string[]) => Bun.spawnSync(['git', ...a], { cwd: root })
    git('init', '-q')
    expect(vx(['lock']).exitCode).toBe(0)
    git('add', '-A')
    git('-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'commit', '-q', '-m', 'i')
  })
  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const git = (...a: string[]) => Bun.spawnSync(['git', ...a], { cwd: root })
  const vx = (args: string[], run?: string) => {
    const { VX_DTE_RUN: _, ...env } = process.env
    return Bun.spawnSync([process.execPath, BIN, ...args], {
      cwd: root,
      env: { ...env, ...(run === undefined ? {} : { VX_DTE_RUN: run }), NO_COLOR: '1' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
  }

  it('writes in its grants on the worker, and the files come back', async () => {
    const r = vx(['run', 'a#gen'], crypto.randomUUID())
    expect([r.exitCode, r.stdout.toString() + r.stderr.toString()]).toEqual([0, expect.any(String)])
    const where = (await readFile(path.join(root, 'a/out/where.txt'), 'utf8')).trim()
    expect(where).not.toBe(path.join(root, 'a'))
    expect(where.endsWith(`${path.sep}a`)).toBe(true)
  }, 60_000)

  // Taken for a refusal, the note put back what the task had written.
  it('gives a dependant what a task that passed with a note wrote over a committed file', () => {
    const r = vx(['run', 'n#use'], crypto.randomUUID())
    const said = r.stdout.toString() + r.stderr.toString()
    expect([r.exitCode, said]).toEqual([0, expect.stringContaining('client:new')])
    expect(said).toContain('hid paths')
  }, 60_000)

  // The worker took back every empty bind after the task, an empty stamp
  // the task wrote too: saved as no file, every hit restored none (2026-10-24).
  it('keeps an empty file the task wrote over its write grant', async () => {
    const r = vx(['run', 'a#stamp'], crypto.randomUUID())
    expect([r.exitCode, r.stdout.toString() + r.stderr.toString()]).toEqual([0, expect.any(String)])
    expect(await Bun.file(path.join(root, 'a/stamp')).exists()).toBe(true)
  }, 60_000)

  it('reads a dependency’s outputs, listed on the worker', () => {
    const r = vx(['run', 'b#use'], crypto.randomUUID())
    const out = r.stdout.toString() + r.stderr.toString()
    expect([r.exitCode, out]).toEqual([0, expect.stringContaining('got:')])
    // CONTROL: the same read with no dependency is behind the project wall.
    const blind = vx(['run', 'b#blind'], crypto.randomUUID())
    expect(blind.exitCode).not.toBe(0)
  }, 120_000)

  it('an uncached task’s file is here when the run ends, its dependant run meanwhile', async () => {
    const r = vx(['run', 'b#after'], crypto.randomUUID())
    const out = r.stdout.toString() + r.stderr.toString()
    expect([r.exitCode, out]).toEqual([0, expect.stringContaining('after:RAW')])
    expect(await readFile(path.join(root, 'a/raw.txt'), 'utf8')).toBe('RAW\n')
  }, 60_000)

  // The fix was worked out against this checkout's disk, where the write
  // the worker's bind let through never landed: it read the file as one vx
  // would make empty before the run and granted the whole project, `'.'`.
  it('names the same narrow write grant as a run here', () => {
    const r = vx(['run', 'a#stray'], crypto.randomUUID())
    const out = r.stdout.toString() + r.stderr.toString()
    expect(r.exitCode).not.toBe(0)
    expect(out).toContain("fix: exec.sandbox.allow: { write: ['stray.txt'] }")
  }, 60_000)

  // Worked out against this checkout's disk, where the worker's writes
  // never land: the reasons a run here gives were left off.
  it('says why outputs matched nothing as a run here does', () => {
    const said = (task: string) => {
      const r = vx(['run', `a#${task}`], crypto.randomUUID())
      return r.stdout.toString() + r.stderr.toString()
    }
    expect(said('none')).toContain('— it wrote none of its outputs:')
    expect(said('asfile')).toContain('— a folder was declared, a file was written: folder')
  }, 60_000)

  // The worker reports the signal it sent, as a run here knows it: the
  // line said only "as its executor reported".
  it('says how a timed-out task was stopped, as a run here does', () => {
    const r = vx(['run', 'a#slow'], crypto.randomUUID())
    expect(r.stdout.toString() + r.stderr.toString()).toContain(
      '[vx] timed out after 1000ms — killed (SIGTERM)',
    )
  }, 60_000)

  it('fails a read outside its grants, naming this checkout', () => {
    const r = vx(['run', 'a#peek'], crypto.randomUUID())
    const out = r.stdout.toString() + r.stderr.toString()
    expect(r.exitCode).not.toBe(0)
    expect(out).not.toContain('secret\n')
    expect(out).toContain(path.join('secret', 's.txt'))
  }, 60_000)

  // The worker builds a task's sandbox on its own machine: its home's
  // credential stores are walled, not the orchestrator's (which may be
  // another OS, 2026-10-22).
  it('walls the worker’s own credential stores, not the orchestrator’s', async () => {
    // Typed here: the checker of this project may not read the relay's source.
    const { serveRelay } = (await import(RELAY)) as {
      serveRelay(o: { hostname: string; port: number }): { url: string; stop(): Promise<void> }
    }
    const server = serveRelay({ hostname: '127.0.0.1', port: 0 })
    const homes = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-homes-'))
    const config = path.join(root, '.vx/workspace.mjs')
    const before = await readFile(config, 'utf8')
    const commit = () =>
      git('-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'commit', '-qam', 'r')
    try {
      await mkdir(path.join(homes, 'worker/.ssh'), { recursive: true })
      await mkdir(path.join(homes, 'orc'), { recursive: true })
      await writeFile(path.join(homes, 'worker/.ssh/id'), 'WORKER-KEY\n')
      await writeFile(
        config,
        `import { dte } from ${JSON.stringify(DTE)}
import { sandbox } from ${JSON.stringify(SANDBOX_INDEX)}
export default { plugins: [sandbox(), dte({ relay: ${JSON.stringify(server.url)} })] }
`,
      )
      commit()
      // A worker needs a checkout of its own: vx refuses one in the run's.
      const other = path.join(homes, 'checkout')
      git('clone', '-q', root, other)
      const { VX_DTE_RUN: _, ...env } = process.env
      const shared = {
        VX_DTE_RUN: crypto.randomUUID(),
        VX_DTE_SECRET: 'hand-secret',
        NO_COLOR: '1',
      }
      const spawn = (args: string[], home: string, cwd = root) =>
        Bun.spawn([process.execPath, BIN, ...args], {
          cwd,
          env: { ...env, ...shared, HOME: path.join(homes, home) },
          stdout: 'pipe',
          stderr: 'pipe',
        })
      const run = spawn(['run', 'k#key'], 'orc')
      // A worker before the run is live leaves at once ("has no live run"),
      // and the run waits for one: started again until it joins.
      for (let i = 0; ; i++) {
        const worker = spawn(['dte', 'worker'], 'worker', other)
        const [said] = await Promise.all([new Response(worker.stderr).text(), worker.exited])
        if (!said.includes('has no live run') || i === 50) break
        await Bun.sleep(100)
      }
      const out = (await new Response(run.stdout).text()) + (await new Response(run.stderr).text())
      expect([await run.exited, out.includes('WORKER-KEY')]).toEqual([1, false])
      // On the worker, and walled there: with an option dte() does not take
      // (`local: 0`), the config was refused and this passed with no task run.
      expect(out).toContain('k#key · worker#1')
      expect(out).toContain(path.join(homes, 'worker/.ssh/id'))
    } finally {
      await server.stop()
      await rm(homes, { recursive: true, force: true })
      await writeFile(config, before)
      commit()
    }
  }, 60_000)
})
