// npm-launcher.cjs is the `bin` of the published @vzn/vx package: a
// Node script that execs the platform package's binary, falls back to
// `bun <sourceEntry>`, and otherwise fails with an actionable message. It
// had no pin; the distribution path is exercised only on a release. Driven
// here against a fake install tree, so every arm runs on any platform.

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'

const LAUNCHER = path.resolve(import.meta.dir, '..', 'npm-launcher.cjs')
const KEY = `${process.platform}-${process.arch}`
const NODE = Bun.which('node')

describe.skipIf(NODE === null)('npm launcher', () => {
  let root: string
  let pkgDir: string
  let binDir: string

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'vx-launcher-'))
    // The published package: launcher.cjs beside its package.json.
    pkgDir = path.join(root, 'node_modules', '@vzn', 'vx')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: '@vzn/vx', version: '9.9.9' }),
    )
    binDir = path.join(root, 'bin')
    mkdirSync(binDir)
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  async function launcherReady(): Promise<void> {
    writeFileSync(path.join(pkgDir, 'launcher.cjs'), await Bun.file(LAUNCHER).text())
  }

  function run(
    args: string[],
    pathDirs: string[],
    env: Record<string, string> = {},
  ): { code: number | null; out: string; err: string } {
    const p = Bun.spawnSync({
      cmd: [NODE!, path.join(pkgDir, 'launcher.cjs'), ...args],
      cwd: root,
      env: { PATH: pathDirs.join(':'), HOME: root, ...env },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() }
  }

  it('execs the platform package binary with the argv and mirrors its exit code', async () => {
    await launcherReady()
    const plat = path.join(root, 'node_modules', '@vzn', `vx-${KEY}`)
    mkdirSync(plat, { recursive: true })
    writeFileSync(path.join(plat, 'package.json'), JSON.stringify({ name: `@vzn/vx-${KEY}` }))
    const bin = path.join(plat, 'vx')
    writeFileSync(bin, '#!/bin/sh\necho "fake binary: $@"\nexit 7\n')
    chmodSync(bin, 0o755)
    const r = run(['run', 'build', '--all'], ['/usr/bin', '/bin'])
    expect(r.out).toBe('fake binary: run build --all\n')
    expect(r.code).toBe(7)
  })

  it('the binary replaces the launcher where Node can execve, and is its child where not', async () => {
    await launcherReady()
    const plat = path.join(root, 'node_modules', '@vzn', `vx-${KEY}`)
    mkdirSync(plat, { recursive: true })
    writeFileSync(path.join(plat, 'package.json'), JSON.stringify({ name: `@vzn/vx-${KEY}` }))
    const bin = path.join(plat, 'vx')
    writeFileSync(bin, '#!/bin/sh\necho $$\n')
    chmodSync(bin, 0o755)
    const p = Bun.spawn({
      cmd: [NODE!, path.join(pkgDir, 'launcher.cjs')],
      cwd: root,
      env: { PATH: '/usr/bin:/bin', HOME: root },
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const out = (await new Response(p.stdout).text()).trim()
    expect(await p.exited).toBe(0)
    const canExec =
      Bun.spawnSync({
        cmd: [NODE!, '-p', 'typeof process.execve'],
      })
        .stdout.toString()
        .trim() === 'function'
    expect(Number(out) === p.pid).toBe(canExec)
  })

  it('a signal sent to the launcher alone reaches the binary, and the launcher exits with it', async () => {
    // Differential: under spawnSync, SIGINT killed the Node launcher and
    // left the binary running under init.
    await launcherReady()
    const plat = path.join(root, 'node_modules', '@vzn', `vx-${KEY}`)
    mkdirSync(plat, { recursive: true })
    writeFileSync(path.join(plat, 'package.json'), JSON.stringify({ name: `@vzn/vx-${KEY}` }))
    const bin = path.join(plat, 'vx')
    const heard = path.join(root, 'heard')
    const ready = path.join(root, 'ready')
    writeFileSync(
      bin,
      `#!/bin/sh\ntrap 'echo INT > ${heard}; exit 130' INT\necho up > ${ready}\nwhile :; do sleep 0.05; done\n`,
    )
    chmodSync(bin, 0o755)
    const p = Bun.spawn({
      cmd: [NODE!, path.join(pkgDir, 'launcher.cjs')],
      cwd: root,
      env: { PATH: '/usr/bin:/bin', HOME: root },
      stdout: 'ignore',
      stderr: 'ignore',
    })
    const deadline = Date.now() + 10_000
    while (!(await Bun.file(ready).exists())) {
      if (Date.now() > deadline) throw new Error('the fake binary never started')
      await Bun.sleep(20)
    }
    p.kill('SIGINT')
    expect(await p.exited).toBe(130)
    expect(await Bun.file(heard).text()).toBe('INT\n')
  })

  // A shell running `vx run` in a script stops on Ctrl-C only when its
  // child DIED of SIGINT; the launcher exited 130 instead, and the script
  // ran its next line (cli.md § Exit codes: vx dies of the signal).
  it('dies of the signal its child died of, not with the code', async () => {
    await launcherReady()
    const fakeBun = path.join(binDir, 'bun')
    writeFileSync(
      fakeBun,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.4.0; exit 0; fi\nkill -s "$5" $$\nexit 9\n',
    )
    chmodSync(fakeBun, 0o755)
    mkdirSync(path.join(pkgDir, 'src'))
    writeFileSync(path.join(pkgDir, 'src', 'bin.ts'), '')
    for (const sig of ['INT', 'TERM'] as const) {
      const p = Bun.spawnSync({
        cmd: [NODE!, path.join(pkgDir, 'launcher.cjs'), sig],
        cwd: root,
        env: { PATH: [binDir, '/usr/bin', '/bin'].join(':'), HOME: root },
      })
      expect(`${p.exitCode} ${p.signalCode}`).toBe(`null SIG${sig}`)
    }
  })

  it('with no platform package and no bun, fails with the actionable message', async () => {
    await launcherReady()
    const r = run(['--version'], ['/usr/bin', '/bin'])
    expect(r.code).toBe(1)
    // It said no binary exists for a platform vx ships for, and to reinstall,
    // which a lockfile written on another platform undoes every time.
    expect(r.err).toContain(`vx: @vzn/vx-${KEY} is not installed`)
    expect(r.err).toContain('remove node_modules and the\n  lockfile, then install.')
  })

  it('with no platform package but bun on PATH, runs the shipped source through bun', async () => {
    await launcherReady()
    const fakeBun = path.join(binDir, 'bun')
    writeFileSync(
      fakeBun,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.4.0; exit 0; fi\necho "fake bun: $@"\n',
    )
    chmodSync(fakeBun, 0o755)
    mkdirSync(path.join(pkgDir, 'src'))
    writeFileSync(path.join(pkgDir, 'src', 'bin.ts'), '') // sourceEntry must exist
    const r = run(['--version'], [binDir, '/usr/bin', '/bin'])
    expect(r.code).toBe(0)
    // The launcher locates the source beside its own REAL path (import.meta.url).
    expect(r.out).toBe(
      `fake bun: --no-env-file --no-install --config=/dev/null ${path.join(realpathSync(pkgDir), 'src', 'bin.ts')} --version\n`,
    )
  })

  it('runs through the .bin symlink npm makes, under NODE_OPTIONS=--preserve-symlinks-main', async () => {
    // Differential: the main module's path stayed `.bin/vx`, so
    // `require('./package.json')` read `.bin/package.json` and the launcher
    // died MODULE_NOT_FOUND with a stack before vx started.
    await launcherReady()
    const plat = path.join(root, 'node_modules', '@vzn', `vx-${KEY}`)
    mkdirSync(plat, { recursive: true })
    writeFileSync(path.join(plat, 'package.json'), JSON.stringify({ name: `@vzn/vx-${KEY}` }))
    writeFileSync(path.join(plat, 'vx'), '#!/bin/sh\necho "fake binary: $@"\n')
    chmodSync(path.join(plat, 'vx'), 0o755)
    const dotBin = path.join(root, 'node_modules', '.bin')
    mkdirSync(dotBin)
    symlinkSync('../@vzn/vx/launcher.cjs', path.join(dotBin, 'vx'))
    for (const opts of [
      '',
      '--preserve-symlinks-main',
      '--preserve-symlinks --preserve-symlinks-main',
    ]) {
      const p = Bun.spawnSync({
        cmd: [NODE!, path.join(dotBin, 'vx'), 'run', 'a b'],
        cwd: root,
        env: { PATH: '/usr/bin:/bin', HOME: root, NODE_OPTIONS: opts },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      expect({
        opts,
        out: p.stdout.toString(),
        err: p.stderr.toString(),
        code: p.exitCode,
      }).toEqual({
        opts,
        out: 'fake binary: run a b\n',
        err: '',
        code: 0,
      })
    }
  })

  // musl has no glibc loader, so the glibc binary's execve fails ENOENT. The
  // stub hides the loader the way an Alpine host lacks it.
  describe.skipIf(process.platform !== 'linux')('without glibc (musl)', () => {
    function musl(): Record<string, string> {
      const stub = path.join(root, 'no-glibc.cjs')
      writeFileSync(
        stub,
        `const fs = require('node:fs'); const real = fs.existsSync
fs.existsSync = (p) => (String(p).includes('/ld-linux-') ? false : real(p))\n`,
      )
      return { NODE_OPTIONS: `--require ${stub}` }
    }

    function platformPackage(): void {
      const plat = path.join(root, 'node_modules', '@vzn', `vx-${KEY}`)
      mkdirSync(plat, { recursive: true })
      writeFileSync(path.join(plat, 'package.json'), JSON.stringify({ name: `@vzn/vx-${KEY}` }))
      writeFileSync(path.join(plat, 'vx'), '#!/bin/sh\necho "glibc binary"\n')
      chmodSync(path.join(plat, 'vx'), 0o755)
    }

    it('skips the glibc binary and runs the source through bun', async () => {
      await launcherReady()
      platformPackage()
      const fakeBun = path.join(binDir, 'bun')
      writeFileSync(
        fakeBun,
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.4.0; exit 0; fi\necho "fake bun"\n',
      )
      chmodSync(fakeBun, 0o755)
      mkdirSync(path.join(pkgDir, 'src'))
      writeFileSync(path.join(pkgDir, 'src', 'bin.ts'), '')
      const r = run(['--version'], [binDir, '/usr/bin', '/bin'], musl())
      expect(r.out).toBe('fake bun\n')
      expect(r.code).toBe(0)
    })

    it('with no bun, names musl as the cause', async () => {
      await launcherReady()
      platformPackage()
      const r = run(['--version'], ['/usr/bin', '/bin'], musl())
      expect(r.code).toBe(1)
      expect(r.err.split('\n')[0]).toBe(`vx: no prebuilt binary for ${KEY} without glibc (musl).`)
    })

    it('control: with the loader present, the glibc binary runs', async () => {
      await launcherReady()
      platformPackage()
      expect(run(['--version'], ['/usr/bin', '/bin']).out).toBe('glibc binary\n')
    })
  })
})
