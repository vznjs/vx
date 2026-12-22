// A compiled Bun binary reads `bunfig.toml` from its working directory and
// runs its `preload` in its own process unless built with
// --no-compile-autoload-bunfig: `vx --version` in a cloned workspace ran
// that workspace's code inside vx, before any config was asked for. The
// binary is built here with the release's own flags (`compile.bun.*` in
// vx.config.ts), so the test holds the binary users install.
import { cp, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { fork } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, it } from 'bun:test'

const root = path.resolve(import.meta.dir, '..')
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true })
})

/** The release command's flags, less the target, the define and the paths. */
async function releaseFlags(): Promise<string[]> {
  const config = await Bun.file(path.join(root, 'vx.config.ts')).text()
  const flags = /`bun build --compile ([^`]*?) --target=/.exec(config)?.[1]
  expect(flags).toBeDefined()
  return flags!.split(/\s+/)
}

let bin = ''
beforeAll(async () => {
  const out = await mkdtemp(path.join(os.tmpdir(), 'vx-bunfig-bin-'))
  dirs.push(out)
  // Built in a copy, as run-keys.test.ts does: a compile writes its temps
  // in its working directory, which a sandboxed shard may not write.
  const copy = path.join(out, 'vx')
  await cp(path.join(root, 'src'), path.join(copy, 'src'), { recursive: true })
  await cp(path.join(root, 'package.json'), path.join(copy, 'package.json'))
  await symlink(path.join(root, 'node_modules'), path.join(copy, 'node_modules'))
  await symlink(path.join(root, '..', '..', 'node_modules'), path.join(out, 'node_modules'))
  bin = path.join(out, 'vx-bin')
  const build = Bun.spawnSync({
    cmd: [
      process.execPath,
      'build',
      '--compile',
      ...(await releaseFlags()),
      'src/bin.ts',
      '--outfile',
      bin,
    ],
    cwd: copy,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(`${build.exitCode}\n${build.stderr.toString()}`).toStartWith('0\n')
}, 120_000)

it('a binary built with the release flags runs no workspace bunfig preload', async () => {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'vx-bunfig-ws-'))
  dirs.push(ws)
  await writeFile(path.join(ws, 'bunfig.toml'), 'preload = ["./pre.ts"]\n')
  await writeFile(path.join(ws, 'pre.ts'), 'console.error("WORKSPACE PRELOAD RAN")\n')
  const r = Bun.spawnSync({ cmd: [bin, '--version'], cwd: ws, stdout: 'pipe', stderr: 'pipe' })
  expect(r.exitCode).toBe(0)
  expect(r.stdout.toString() + r.stderr.toString()).not.toContain('WORKSPACE PRELOAD RAN')
})

// `process.execPath` in a config or plugin is the vx binary: a helper started
// with it, or by `fork()`, was read as a verb ("unknown command: child.mjs").
it('the binary started with a script runs it, a fork keeping its channel', async () => {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'vx-script-ws-'))
  dirs.push(ws)
  await writeFile(
    path.join(ws, 'child.mjs'),
    `if (process.send) process.on('message', (m) => { process.send(m + 1); process.disconnect() })
else { console.log(process.argv.slice(1).join(' ')); setTimeout(() => process.exit(4), 5) }
`,
  )
  const run = (...args: string[]) => {
    const p = Bun.spawnSync({ cmd: [bin, ...args], cwd: ws, stdout: 'pipe', stderr: 'pipe' })
    return [p.exitCode, p.stdout.toString().trim()]
  }
  expect(run('child.mjs', 'a', '--b')).toEqual([4, `${await realpath(ws)}/child.mjs a --b`])
  // Control: no such file is still a verb vx does not know.
  expect(run('absent.mjs')).toEqual([1, ''])
  // It is the main module, as under `bun`.
  await writeFile(path.join(ws, 'main.ts'), 'if (import.meta.main) console.log("main")\n')
  await writeFile(path.join(ws, 'main.cjs'), 'if (require.main === module) console.log("main")\n')
  expect([run('main.ts'), run('main.cjs')]).toEqual([
    [0, 'main'],
    [0, 'main'],
  ])
  await writeFile(path.join(ws, 'pre.mjs'), 'globalThis.loaded = 1\n')
  await writeFile(path.join(ws, 'late.mjs'), 'process.send(globalThis.loaded)\n')
  const late = fork(path.join(ws, 'late.mjs'), [], {
    cwd: ws,
    execPath: bin,
    execArgv: ['--import', './pre.mjs'],
  })
  expect(await new Promise((done) => late.on('message', done).on('exit', done))).toBe(1)
  const child = fork(path.join(ws, 'child.mjs'), [], { execPath: bin })
  const answer = new Promise((resolve) => {
    child.on('message', resolve)
    child.on('exit', (code) => resolve(`exit ${code}`))
  })
  child.send(1)
  expect(await answer).toBe(2)
})
