#!/usr/bin/env node
// `npx @vzn/vx-migrate`: the package's bin. vx-migrate is TypeScript that Bun
// runs, and a machine with Node may have no Bun: `bin.ts` as the bin ended at
// "env: 'bun': No such file". The released vx carries its own Bun, and npm
// installs it beside this package (`@vzn/vx` is its peer), so that one runs
// it. No released vx here (a source checkout, an unknown platform): the
// `bun` on PATH.
//
// Under `bunx` on a machine with no Node, Bun runs this file itself.

'use strict'

const { spawn } = require('node:child_process')
const { existsSync, realpathSync } = require('node:fs')
const { constants } = require('node:os')
const path = require('node:path')

// The real directory: npm's `.bin` entry is a symlink to this file.
const here = path.dirname(realpathSync(__filename))

/** The released vx's binary: under `@vzn/vx`'s own node_modules or beside it, as its launcher looks. */
function releasedVx() {
  const pkg = `vx-${process.platform}-${process.arch}`
  for (const dir of require.resolve.paths('@vzn/vx') ?? []) {
    const vx = path.join(dir, '@vzn', 'vx')
    if (!existsSync(vx)) continue
    const real = realpathSync(vx)
    return [
      path.join(real, 'node_modules', '@vzn', pkg, 'vx'),
      path.join(real, '..', pkg, 'vx'),
    ].find((f) => existsSync(f))
  }
  return undefined
}

// musl has no loader for the released binary.
const glibc = { x64: '/lib64/ld-linux-x86-64.so.2', arm64: '/lib/ld-linux-aarch64.so.1' }
const starts = process.platform !== 'linux' || existsSync(glibc[process.arch] ?? '/')
const released = process.versions.bun || !starts ? undefined : releasedVx()
const script = [path.join(here, 'bin.ts'), ...process.argv.slice(2)]

// A released vx runs a script it is given, and reads no `.env` or bunfig; a
// Bun must be told not to.
const child =
  released === undefined
    ? spawn(
        process.versions.bun ? process.execPath : 'bun',
        ['--no-env-file', '--no-install', '--config=/dev/null', ...script],
        { stdio: 'inherit' },
      )
    : spawn(released, script, { stdio: 'inherit' })
// Ctrl-C reaches the whole group; a stop sent to this process alone goes on.
for (const sig of ['SIGTERM', 'SIGHUP']) process.on(sig, () => child.kill(sig))
process.on('SIGINT', () => {})
child.on('error', (err) => {
  process.stderr.write(
    err.code === 'ENOENT'
      ? 'vx-migrate: no released vx beside this package and no bun on PATH; install Bun (https://bun.sh), or run npx @vzn/vx-migrate again with its optional dependencies\n'
      : `vx-migrate: failed to launch (${err.message})\n`,
  )
  process.exit(1)
})
child.on('exit', (code, signal) =>
  process.exit(signal ? 128 + (constants.signals[signal] ?? 1) : (code ?? 1)),
)
