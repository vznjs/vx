// A grant means what it says, whatever it names and however much: a device,
// a socket in a hidden folder, a server's port, a folder of thousands of
// entries, a long command. Each was taken by `vx lock` and did nothing, did
// something else, or cost seconds a task (hardening round, 2026-12-22).

import { chownSync, existsSync, realpathSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { initSandbox, resetSandbox } from '@vzn/vx-sandbox/testing'
import { resolveSandboxConfig, runSandboxed } from '@vzn/vx-sandbox/testing'
import type { SandboxConfig } from '../src/index.js'
import { freePort } from './helpers/free-port.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'

const available = await sandboxAvailable('sandbox grants hold')

describe.skipIf(!available || process.platform !== 'linux')('a sandbox grant holds', () => {
  let dir = ''
  let proj = ''
  let server: Server | undefined
  beforeEach(async () => {
    dir = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-holds-')))
    proj = path.join(dir, 'proj')
    await mkdir(path.join(dir, '.vx'))
    await mkdir(proj)
    await initSandbox({ allowAllUnixSockets: true })
  })
  afterEach(async () => {
    server?.close()
    server = undefined
    await resetSandbox()
    await rm(dir, { recursive: true, force: true })
  })
  const box = (
    command: string,
    allow: SandboxConfig['allow'],
    extra: Record<string, unknown> = {},
  ) =>
    runSandboxed({
      command,
      cwd: proj,
      env: process.env,
      baseAllowRead: [],
      baseDenyRead: [dir],
      reportWithin: dir,
      reportLinked: [],
      config: resolveSandboxConfig({ allow: { read: ['.'], ...allow } }, proj),
      ...extra,
    })
  const listen = (at: number | string, onSocket: Parameters<typeof createServer>[1]) =>
    new Promise<void>((resolve) => {
      server = createServer({ allowHalfOpen: true }, onSocket).listen(
        typeof at === 'number' ? { port: at, host: '127.0.0.1' } : { path: at },
        resolve,
      )
    })

  // A listener stood on the port from the start, so `wait-for-it` and every
  // "is the server up?" were told yes with nothing there.
  it('a granted port is closed until a server listens on it', async () => {
    const port = freePort()
    const probe = `bun -e "
      const open = () => Bun.connect({ hostname: '127.0.0.1', port: ${port}, socket: { data() {} } }).then((s) => (s.end(), true), () => false)
      const first = await open()
      console.log(first)
      for (let i = 0; i < 100 && !(await open()); i++) await Bun.sleep(50)
      console.log(await open())"`
    const ran = box(
      probe,
      { network: [`localhost:${port}`] },
      {
        onStdout: (text: string) => {
          if (text.startsWith('false')) void listen(port, (s) => s.end())
        },
      },
    )
    expect((await ran).stdout).toBe('false\ntrue\n')
  }, 30_000)

  // socat ends a connection 0.5 s after one side closed its end.
  it('a slow answer reaches a client that closed its sending side', async () => {
    const port = freePort()
    await listen(port, (s) => {
      s.on('data', () => {})
      s.on('end', () => setTimeout(() => s.end('answer'), 900))
    })
    const r = await box(
      `node -e "const s = require('net').connect({ port: ${port}, host: '127.0.0.1', allowHalfOpen: true }, () => s.end('q')); s.on('data', (d) => console.log(String(d)))"`,
      { network: [`localhost:${port}`] },
    )
    expect(r.stdout).toBe('answer\n')
  }, 30_000)

  it('a granted unix socket is there, its folder hidden', async () => {
    const at = path.join(dir, 's.sock')
    await listen(at, (s) => s.end('hi'))
    const r = await box(
      `node -e "require('net').connect('${at}').on('data', (d) => console.log(String(d))).on('error', (e) => console.log(e.code))"`,
      { unixSockets: ['../s.sock'] },
    )
    expect(r.stdout).toBe('hi\n')
  }, 30_000)

  // The sandbox's own `/dev` was laid over every grant in it.
  it('a granted path under /dev is the machine’s', async () => {
    const at = `/dev/shm/vx-holds-${process.pid}`
    await mkdir(at)
    try {
      await writeFile(path.join(at, 'in'), 'in\n')
      const seen = await box(`cat ${at}/in`, { read: ['.', at] })
      const hidden = await box(`cat ${at}/in || true`, {})
      const wrote = await box(`echo out > ${at}/out`, { write: [`${at}/`] })
      expect([
        seen.stdout,
        hidden.stdout,
        wrote.exitCode,
        existsSync(path.join(at, 'out')),
      ]).toEqual(['in\n', '', 0, true])
    } finally {
      await rm(at, { recursive: true, force: true })
    }
  }, 30_000)

  // One `'` is some 150 bytes once the wrap has quoted it at each level, and
  // one argument holds 128 KiB: 350 quoted names after `--` were refused.
  it('a command of 1,000 quoted arguments runs', async () => {
    const forwardArgs = Array.from({ length: 1_000 }, (_, i) => `src/[id]/it's ${i}.ts`)
    const r = await box('printf "%s\\n"', {}, { forwardArgs })
    expect(r.stdout.trimEnd().split('\n')).toEqual(forwardArgs)
  }, 30_000)

  // One mount an entry: 1,800 installed packages beside a granted cache took
  // bwrap 6.5 s, and 5,000 it refused.
  it('a write inside a folder of 5,000 entries: the rest is seen, and read-only', async () => {
    const modules = path.join(proj, 'node_modules')
    await mkdir(path.join(modules, '.cache'), { recursive: true })
    await Promise.all(Array.from({ length: 5_000 }, (_, i) => mkdir(path.join(modules, `p${i}`))))
    await writeFile(path.join(modules, 'p7', 'i.js'), 'seven\n')
    const r = await box(
      'ls node_modules | wc -l; cat node_modules/p7/i.js; echo x > node_modules/.cache/x; echo x 2>/dev/null > node_modules/p7/i.js || echo refused',
      { write: ['node_modules/.cache/'] },
    )
    expect(r.stdout).toBe('5000\nseven\nrefused\n')
    expect(existsSync(path.join(modules, '.cache', 'x'))).toBe(true)
  }, 30_000)

  // Shown as one folder of copies. As hard links they changed the files'
  // own ctime, and vx took a dependency's outputs for edited while it ran.
  it('a read pattern of 3,000 files among others: only those, none touched', async () => {
    await mkdir(path.join(proj, 'src'))
    await Promise.all(
      Array.from({ length: 3_000 }, async (_, i) => {
        await writeFile(path.join(proj, 'src', `f${i}.ts`), `${i}\n`)
        await writeFile(path.join(proj, 'src', `f${i}.css`), '')
      }),
    )
    const before = statSync(path.join(proj, 'src', 'f1.ts')).ctimeMs
    const r = await box('ls src | wc -l; cat src/f2999.ts; ls src/*.css 2>/dev/null; true', {
      read: ['src/**/*.ts'],
    })
    expect(r.stdout).toBe('3000\n2999\n')
    expect(statSync(path.join(proj, 'src', 'f1.ts')).ctimeMs).toBe(before)
  }, 30_000)

  // Root outside the sandbox reads it; inside, `cat key | wc -c` read nothing
  // and the task was green.
  it.skipIf(process.geteuid?.() !== 0)(
    'vx as root: a granted file private to another user fails the task that reads it',
    async () => {
      const key = path.join(proj, 'key')
      await writeFile(key, 'k', { mode: 0o600 })
      const own = await box('cat key', {})
      chownSync(key, 1000, 1000)
      const other = await box('cat key | wc -c', {})
      expect([own.stdout, own.violations]).toEqual(['k', []])
      expect(other.violations.map((v) => v.line)).toEqual([
        `openat(key) = -1 EACCES  [${key}]: granted, but it is private to user 1000, and vx runs as root, which in the sandbox may open its own private files only`,
      ])
    },
    30_000,
  )

  // The kernel guards them by their owner alone, and in a root container
  // that is the task: `echo x >/proc/sys/kernel/hostname` renamed the machine.
  it.skipIf(process.getuid?.() !== 0)('root’s task changes no setting of the machine', async () => {
    const at = '/proc/sys/vm/swappiness'
    const r = await box(`x=$(cat ${at}); echo "$x" > ${at}`, {})
    expect(r.exitCode).not.toBe(0)
    expect(r.stderr).toMatch(/not permitted|Permission denied|Read-only/)
    // Nor by another name for it.
    for (const other of ['$TMPDIR/l', '/proc/self/root/proc/sys/vm/swappiness']) {
      const by = await box(`ln -s ${at} "$TMPDIR/l"; x=$(cat ${at}); echo "$x" > ${other}`, {})
      expect(by.exitCode).not.toBe(0)
      expect(by.stderr).toMatch(/not permitted|Permission denied|Read-only/)
    }
    // CONTROL: its own process's files are its own.
    expect(await box('echo hi > /proc/self/comm && cat /proc/self/comm', {})).toMatchObject({
      exitCode: 0,
    })
  })

  // Every box counted from 1, so tasks at the same time named their temp
  // files in a shared cache alike (`cache.json.7`).
  it.skipIf(process.getuid?.() !== 0)('tasks at once have process ids of their own', async () => {
    const ids = await Promise.all(
      [1, 2, 3, 4].map(async () => (await box("sh -c 'echo $$'; :", {})).stdout.trim()),
    )
    expect(new Set(ids).size).toBe(4)
  })

  it('a program that ends in the background after the command is not cut off', async () => {
    const r = await box('(sleep 0.05; echo late > late.txt) & echo up', { write: ['.'] })
    expect([r.exitCode, existsSync(path.join(proj, 'late.txt'))]).toEqual([0, true])
  })
})
