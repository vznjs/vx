// A global vx hands every call to the project's own @vzn/vx
// (2026-10-13). Both halves: npm-launcher.sh's walk, driven against fake
// install trees with a PATH holding only the tools the script uses, and
// the compiled binary's (`localVx`, `handOff`).

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { localVx, RETIER_LOCK_BYTES, retierJit, upgradesOnlyItself } from '../src/handoff.js'

const LAUNCHER = path.resolve(import.meta.dir, '..', 'npm-launcher.sh')
const HANDOFF = path.resolve(import.meta.dir, '..', 'src', 'handoff.ts')
const KEY = `${process.platform}-${process.arch}`
const GLIBC = { x64: '/lib64/ld-linux-x86-64.so.2', arm64: '/lib/ld-linux-aarch64.so.1' }
const loaderPresent =
  process.platform !== 'linux' || existsSync(GLIBC[process.arch as keyof typeof GLIBC] ?? '/')

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vx-handoff-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function exe(file: string, body: string): void {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `#!/bin/sh\n${body}\n`)
  chmodSync(file, 0o755)
}

/** `@vzn/vx` at `pkg` (the launcher) with a platform binary that says `who`, and a `.bin/vx` beside it. */
function install(
  nodeModules: string,
  who: string,
  pkg = path.join(nodeModules, '@vzn', 'vx'),
): void {
  mkdirSync(pkg, { recursive: true })
  writeFileSync(path.join(pkg, 'launcher.sh'), readFileSync(LAUNCHER))
  chmodSync(path.join(pkg, 'launcher.sh'), 0o755)
  writeFileSync(path.join(pkg, 'launcher.cjs'), '')
  exe(path.join(pkg, '..', `vx-${KEY}`, 'vx'), `echo "${who} [\${VX_HANDED_OFF-}] $*"`)
  mkdirSync(path.join(nodeModules, '.bin'), { recursive: true })
  symlinkSync(
    path.relative(path.join(nodeModules, '.bin'), path.join(pkg, 'launcher.sh')),
    path.join(nodeModules, '.bin', 'vx'),
  )
}

describe.skipIf(!loaderPresent)('npm-launcher.sh hands off', () => {
  const tools = path.join(root, 'tools')
  mkdirSync(tools)
  for (const t of ['sh', 'readlink', 'uname']) symlinkSync(Bun.which(t)!, path.join(tools, t))
  exe(path.join(tools, 'node'), 'echo "node $*"; exit 3')
  // A global npm install: <prefix>/lib/node_modules/@vzn/vx, linked from <prefix>/bin/vx.
  const globalNm = path.join(root, 'prefix', 'lib', 'node_modules')
  install(globalNm, 'global')
  const globalVx = path.join(root, 'prefix', 'bin', 'vx')
  mkdirSync(path.dirname(globalVx))
  symlinkSync('../lib/node_modules/@vzn/vx/launcher.sh', globalVx)
  // What the launcher names itself: the path it resolved through the link.
  const globalLauncher = `${root}/prefix/bin/../lib/node_modules/@vzn/vx/launcher.sh`

  const run = (cwd: string, env: Record<string, string> = {}): string =>
    Bun.spawnSync({ cmd: [globalVx, 'run', 'a'], cwd, env: { PATH: tools, ...env } })
      .stdout.toString()
      .trim()

  it('to the first local install from cwd up, one hop, naming the global', () => {
    const repo = path.join(root, 'repo')
    mkdirSync(path.join(repo, '.git'), { recursive: true })
    mkdirSync(path.join(repo, '.vx'), { recursive: true })
    writeFileSync(path.join(repo, '.vx/workspace.ts'), '')
    install(path.join(repo, 'node_modules'), 'local')
    mkdirSync(path.join(repo, 'apps', 'web'), { recursive: true })
    expect(run(path.join(repo, 'apps', 'web'))).toBe(`local [${globalLauncher}] run a`)
  })

  it('runs `vx upgrade -g` itself: it moves only the global (2026-10-16)', () => {
    const repo = path.join(root, 'repo')
    for (const argv of [
      ['upgrade', '-g'],
      ['upgrade', 'v1.2.3', '--global'],
    ]) {
      expect(
        Bun.spawnSync({ cmd: [globalVx, ...argv], cwd: repo, env: { PATH: tools } })
          .stdout.toString()
          .trim(),
      ).toBe(`global [] ${argv.join(' ')}`)
    }
  })

  it('runs itself with no workspace, and stops at the git root', () => {
    // A workspace above the git root belongs to another project.
    const outer = path.join(root, 'outer')
    install(path.join(outer, 'node_modules'), 'outer')
    mkdirSync(path.join(outer, '.vx'), { recursive: true })
    writeFileSync(path.join(outer, '.vx/workspace.mjs'), '')
    const inner = path.join(outer, 'inner')
    mkdirSync(path.join(inner, '.git'), { recursive: true })
    expect(run(inner)).toBe('global [] run a')
    // CONTROL: without the .git the walk reaches it.
    const bare = path.join(outer, 'bare')
    mkdirSync(bare)
    expect(run(bare)).toBe(`outer [${globalLauncher}] run a`)
  })

  it('a .vx/workspace.* that is a broken link or a directory stops the walk, as vx stops', () => {
    // vx refuses it there; handing off to the install above ran the outer root's vx.
    const outer = path.join(root, 'outer-broken')
    install(path.join(outer, 'node_modules'), 'outer')
    mkdirSync(path.join(outer, '.vx'), { recursive: true })
    writeFileSync(path.join(outer, '.vx/workspace.ts'), '')
    for (const [name, plant] of [
      ['link', (at: string) => symlinkSync('../nowhere.ts', at)],
      ['dir', (at: string) => mkdirSync(at)],
    ] as const) {
      const inner = path.join(outer, name)
      mkdirSync(path.join(inner, '.vx'), { recursive: true })
      plant(path.join(inner, '.vx/workspace.mjs'))
      expect(run(inner)).toBe('global [] run a')
    }
  })

  it("from a submodule to the superproject's install; a worktree's .git file stops the walk", () => {
    const sup = path.join(root, 'super')
    mkdirSync(path.join(sup, '.git'), { recursive: true })
    mkdirSync(path.join(sup, '.vx'), { recursive: true })
    writeFileSync(path.join(sup, '.vx/workspace.ts'), '')
    install(path.join(sup, 'node_modules'), 'super')
    const sub = path.join(sup, 'mods', 'sub')
    mkdirSync(sub, { recursive: true })
    writeFileSync(path.join(sub, '.git'), 'gitdir: ../../.git/modules/mods/sub\n')
    expect(run(sub)).toBe(`super [${globalLauncher}] run a`)
    const wt = path.join(sup, 'wt')
    mkdirSync(wt)
    writeFileSync(path.join(wt, '.git'), `gitdir: ${sup}/.git/worktrees/wt\n`)
    expect(run(wt)).toBe('global [] run a')
  })

  // A root-owned file stands in for another user's: only root can chown.
  it.skipIf(process.getuid?.() === 0)('never to a vx another user owns', () => {
    const planted = path.join(root, 'shared')
    mkdirSync(path.join(planted, 'node_modules', '@vzn', 'vx'), { recursive: true })
    mkdirSync(path.join(planted, 'node_modules', '.bin'))
    symlinkSync(Bun.which('echo')!, path.join(planted, 'node_modules', '.bin', 'vx'))
    mkdirSync(path.join(planted, '.vx'), { recursive: true })
    writeFileSync(path.join(planted, '.vx/workspace.ts'), '')
    mkdirSync(path.join(planted, 'mine'))
    expect(run(path.join(planted, 'mine'))).toBe('global [] run a')
  })

  it('never to itself: the global install is the local one', () => {
    mkdirSync(path.join(root, 'prefix', 'lib', '.vx'), { recursive: true })
    writeFileSync(path.join(root, 'prefix', 'lib', '.vx/workspace.ts'), '')
    expect(run(path.join(root, 'prefix', 'lib'))).toBe('global [] run a')
  })

  it('a pnpm symlinked node_modules: the global hands off, the local runs itself', () => {
    const repo = path.join(root, 'pnpm-repo')
    mkdirSync(path.join(repo, '.git'), { recursive: true })
    mkdirSync(path.join(repo, '.vx'), { recursive: true })
    writeFileSync(path.join(repo, '.vx/workspace.ts'), '')
    const nm = path.join(repo, 'node_modules')
    const real = path.join(nm, '.pnpm', '@vzn+vx@1.0.0', 'node_modules', '@vzn', 'vx')
    install(nm, 'local', real)
    mkdirSync(path.join(nm, '@vzn'), { recursive: true })
    symlinkSync(path.relative(path.join(nm, '@vzn'), real), path.join(nm, '@vzn', 'vx'))
    expect(run(repo)).toBe(`local [${globalLauncher}] run a`)
    const own = Bun.spawnSync({
      cmd: [path.join(nm, '.bin', 'vx'), 'x'],
      cwd: repo,
      env: { PATH: tools },
    })
    expect(own.stdout.toString().trim()).toBe('local [] x')
  })

  it('names a local vx that lost its executable bit, as the compiled binary does', () => {
    const repo = path.join(root, 'repo-noexec')
    mkdirSync(path.join(repo, '.git'), { recursive: true })
    mkdirSync(path.join(repo, '.vx'), { recursive: true })
    writeFileSync(path.join(repo, '.vx/workspace.ts'), '')
    install(path.join(repo, 'node_modules'), 'local')
    chmodSync(path.join(repo, 'node_modules', '@vzn', 'vx', 'launcher.sh'), 0o644)
    const p = Bun.spawnSync({ cmd: [globalVx, 'run', 'a'], cwd: repo, env: { PATH: tools } })
    expect([p.exitCode, p.stderr.toString()]).toEqual([
      126,
      `vx: cannot start the project's vx, ${repo}/node_modules/.bin/vx: it is not an executable file. Reinstall the workspace's dependencies.\n`,
    ])
  })

  it('once handed off, never again', () => {
    const repo = path.join(root, 'repo')
    expect(run(repo, { VX_HANDED_OFF: '/elsewhere/vx' })).toBe('global [/elsewhere/vx] run a')
  })
})

describe('the compiled binary hands off', () => {
  const tree = path.join(root, 'bin-tree')
  const standalone = path.join(root, 'standalone', 'vx')
  exe(standalone, 'echo standalone')
  const repo = path.join(tree, 'repo')
  mkdirSync(path.join(repo, '.git'), { recursive: true })
  writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  mkdirSync(path.join(repo, '.vx'), { recursive: true })
  writeFileSync(path.join(repo, '.vx/workspace.ts'), '')
  mkdirSync(path.join(repo, 'node_modules', '@vzn', 'vx'), { recursive: true })
  writeFileSync(path.join(repo, 'node_modules', '@vzn', 'vx', 'package.json'), '{}')
  exe(path.join(repo, 'node_modules', '.bin', 'vx'), 'echo "local [$VX_HANDED_OFF] $*"; exit 7')
  mkdirSync(path.join(repo, 'src'))

  it("finds the workspace root's install from a subdirectory; none past the git root", async () => {
    expect(await localVx(path.join(repo, 'src'), standalone, true)).toBe(
      path.join(repo, 'node_modules', '.bin', 'vx'),
    )
    const nested = path.join(repo, 'vendor', 'other')
    mkdirSync(path.join(nested, '.git'), { recursive: true })
    writeFileSync(path.join(nested, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    expect(await localVx(nested, standalone, true)).toBeNull()
  })

  // The launcher's `[ -z "${VX_HANDED_OFF-}" ]` reads empty as unset; the
  // binary read it as handed off and stayed global.
  it('an empty VX_HANDED_OFF is no hand-off yet, as the launcher reads it', async () => {
    const was = process.env['VX_HANDED_OFF']
    try {
      process.env['VX_HANDED_OFF'] = ''
      expect(await localVx(repo, standalone, true)).toBe(
        path.join(repo, 'node_modules', '.bin', 'vx'),
      )
      // Control: a set one stops the hop.
      process.env['VX_HANDED_OFF'] = '/elsewhere/vx'
      expect(await localVx(repo, standalone, true)).toBeNull()
    } finally {
      if (was === undefined) delete process.env['VX_HANDED_OFF']
      else process.env['VX_HANDED_OFF'] = was
    }
  })

  // pnpm writes a script there, not a link: read as the package's own file,
  // the workspace's binary was not known as its own and handed off to itself.
  it("never from the workspace's own install behind pnpm's `.bin/vx` script", async () => {
    const ws = path.join(tree, 'pnpm')
    // Its global virtual store: outside the workspace.
    const store = path.join(tree, 'links', 'vx@1', 'node_modules', '@vzn')
    install(path.join(ws, 'unlinked'), 'own', path.join(store, 'vx'))
    writeFileSync(path.join(store, 'vx', 'package.json'), '{}')
    mkdirSync(path.join(ws, 'node_modules', '@vzn'), { recursive: true })
    symlinkSync(path.join(store, 'vx'), path.join(ws, 'node_modules', '@vzn', 'vx'))
    exe(path.join(ws, 'node_modules', '.bin', 'vx'), 'exec "$0"')
    mkdirSync(path.join(ws, '.vx'))
    writeFileSync(path.join(ws, '.vx/workspace.ts'), '')
    expect(await localVx(ws, path.join(store, `vx-${KEY}`, 'vx'), true)).toBeNull()
    // Control: another vx does hand off.
    expect(await localVx(ws, standalone, true)).toBe(path.join(ws, 'node_modules', '.bin', 'vx'))
  })

  it("from a submodule to the superproject's install", async () => {
    const sub = path.join(repo, 'mods', 'sub')
    mkdirSync(sub, { recursive: true })
    writeFileSync(path.join(sub, '.git'), 'gitdir: ../../.git/modules/mods/sub\n')
    expect(await localVx(sub, standalone, true)).toBe(path.join(repo, 'node_modules', '.bin', 'vx'))
  })

  it("never from source, from the workspace's own install, or to itself", async () => {
    expect(await localVx(repo, standalone, false)).toBeNull()
    expect(await localVx(repo, `${repo}/node_modules/@vzn/vx-linux-x64/vx`, true)).toBeNull()
    // The local .bin entry is this very binary.
    const self = path.join(tree, 'self')
    mkdirSync(path.join(self, 'node_modules', '@vzn', 'vx'), { recursive: true })
    writeFileSync(path.join(self, 'node_modules', '@vzn', 'vx', 'package.json'), '{}')
    mkdirSync(path.join(self, 'node_modules', '.bin'))
    mkdirSync(path.join(self, '.vx'), { recursive: true })
    writeFileSync(path.join(self, '.vx/workspace.ts'), '')
    symlinkSync(standalone, path.join(self, 'node_modules', '.bin', 'vx'))
    expect(await localVx(self, standalone, true)).toBeNull()
  })

  // `yarn dlx` starts the launcher's Node half, which looks for no project vx,
  // and its shell half walks the names: a link into a package missed it.
  it('a global npm install does, and one stored elsewhere knows its own launcher', async () => {
    const bin = path.join(repo, 'node_modules', '.bin', 'vx')
    const other = path.join(root, 'g', 'lib', 'node_modules', '@vzn', `vx-${KEY}`, 'vx')
    exe(other, 'echo global')
    expect(await localVx(path.join(repo, 'src'), other, true)).toBe(bin)
    // pnpm's global store: the workspace links to it, launcher and binary.
    const linked = path.join(tree, 'linked')
    const store = path.join(tree, 'store', 'node_modules', '@vzn', 'vx')
    install(path.join(linked, 'node_modules'), 'own', store)
    writeFileSync(path.join(store, 'package.json'), '{}')
    mkdirSync(path.join(linked, 'node_modules', '@vzn'))
    symlinkSync(store, path.join(linked, 'node_modules', '@vzn', 'vx'))
    mkdirSync(path.join(linked, '.vx'))
    writeFileSync(path.join(linked, '.vx/workspace.ts'), '')
    expect(await localVx(linked, path.join(store, '..', `vx-${KEY}`, 'vx'), true)).toBeNull()
  })

  it('never for `vx upgrade -g`, which moves only the global', () => {
    expect(
      [['upgrade', '-g'], ['upgrade', '--global', 'v1'], ['upgrade'], ['run', '-g'], []].map(
        upgradesOnlyItself,
      ),
    ).toEqual([true, true, false, false, false])
  })

  it('never to a vx another user owns', async () => {
    const other = (process.getuid?.() ?? 0) + 1
    expect(await localVx(path.join(repo, 'src'), standalone, true, other)).toBeNull()
  })

  it('runs the local vx with the arguments and exits with its code, naming itself', () => {
    const p = Bun.spawnSync({
      cmd: [
        process.execPath,
        '-e',
        `const { handOff, localVx } = await import(${JSON.stringify(HANDOFF)}); await handOff(await localVx(process.cwd(), ${JSON.stringify(standalone)}, true), ['run', 'a b'])`,
      ],
      cwd: repo,
      env: { PATH: process.env['PATH'] ?? '' },
    })
    expect([p.exitCode, p.stdout.toString().trim()]).toEqual([
      7,
      `local [${process.execPath}] run a b`,
    ])
  })

  it('names a local vx it cannot start, with the shell codes, not a stack', () => {
    const start = (body: string, mode: number): [number, string] => {
      const bin = path.join(root, 'unstartable', 'vx')
      mkdirSync(path.dirname(bin), { recursive: true })
      writeFileSync(bin, body)
      chmodSync(bin, mode)
      const p = Bun.spawnSync({
        cmd: [
          process.execPath,
          '-e',
          `const { handOff } = await import(${JSON.stringify(HANDOFF)}); await handOff(${JSON.stringify(bin)}, ['run'])`,
        ],
        env: { PATH: process.env['PATH'] ?? '' },
      })
      return [p.exitCode, p.stderr.toString().replaceAll(bin, '<bin>')]
    }
    const fix = ". Reinstall the workspace's dependencies.\n"
    expect(start('#!/bin/sh\necho hi\n', 0o644)).toEqual([
      126,
      `vx: cannot start the project's vx, <bin>: it is not an executable file${fix}`,
    ])
    expect(start('#!/nonexistent/interpreter\n', 0o755)).toEqual([
      127,
      `vx: cannot start the project's vx, <bin>: it, or the interpreter its #! line names, is missing${fix}`,
    ])
  })

  // Turbo #6724: a SIGTERM sent to the global vx alone (a process
  // manager, `kill`) must reach the local vx it handed off to.
  it('passes a SIGTERM sent to it alone on to the local vx', async () => {
    const bin = path.join(root, 'traps', 'vx')
    // Bounded: a broken hand-off leaves no shell looping after the test.
    exe(
      bin,
      "trap 'echo got-term; exit 0' TERM\necho ready\ni=0; while [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done",
    )
    const p = Bun.spawn({
      cmd: [
        process.execPath,
        '-e',
        `const { handOff } = await import(${JSON.stringify(HANDOFF)}); await handOff(${JSON.stringify(bin)}, [])`,
      ],
      env: { PATH: process.env['PATH'] ?? '' },
      stdout: 'pipe',
    })
    const reader = p.stdout.getReader()
    let out = ''
    while (!out.includes('ready\n')) {
      const { value, done } = await reader.read()
      if (done) break
      out += new TextDecoder().decode(value)
    }
    p.kill('SIGTERM')
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      out += new TextDecoder().decode(value)
    }
    expect([await p.exited, out]).toEqual([0, 'ready\ngot-term\n'])
  })

  // Turbo 45a8dea: a SIGKILL no handler can pass on (`timeout -s KILL`, a
  // process manager killing one pid) reached the global vx alone, and the
  // local vx ran on with its tasks, holding the workspace's run lock.
  it('leaves no local vx running when it is killed outright', async () => {
    const bin = path.join(root, 'traps', 'vx-kill')
    exe(bin, 'echo $$\ni=0; while [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done')
    const p = Bun.spawn({
      cmd: [
        process.execPath,
        '-e',
        `const { handOff } = await import(${JSON.stringify(HANDOFF)}); await handOff(${JSON.stringify(bin)}, [])`,
      ],
      env: { PATH: process.env['PATH'] ?? '' },
      stdout: 'pipe',
    })
    const reader = p.stdout.getReader()
    let out = ''
    while (!out.includes('\n')) {
      const { value, done } = await reader.read()
      if (done) break
      out += new TextDecoder().decode(value)
    }
    const local = Number(out.trim())
    // Never 0 or NaN: `process.kill(0)` would signal this test's own group.
    expect(Number.isInteger(local) && local > 1).toBe(true)
    p.kill('SIGKILL')
    await p.exited
    const alive = (): boolean => {
      try {
        process.kill(local, 0)
        return true
      } catch {
        return false
      }
    }
    // The kernel reaps a killed pid at once; a live orphan stays for 10 s.
    await Bun.sleep(100)
    const orphan = alive()
    if (orphan) process.kill(local, 'SIGKILL')
    expect(orphan).toBe(false)
  })

  // A SIGINT or SIGHUP the global vx was started deaf to (a script's
  // `vx run build &`, nohup) stays ignored in the local vx. Bun spawns it
  // with every signal at its default, so the global names them in the env;
  // with a handler installed here too, the Ctrl-C meant for the foreground
  // job stopped the handed-off run.
  it.skipIf(process.platform !== 'linux')(
    'hands an ignored SIGINT and SIGHUP on to the local vx still ignored',
    () => {
      const HANGUP = path.resolve(import.meta.dir, '..', 'src', 'util', 'hangup.ts')
      const local = `const { startedIgnoring } = await import(${JSON.stringify(HANGUP)}); const said = [startedIgnoring('SIGINT'), startedIgnoring('SIGHUP')]; process.kill(process.pid, 'SIGINT'); await Bun.sleep(100); console.log(said.join(' '), 'alive')`
      const bin = path.join(root, 'ignores', 'vx')
      exe(
        bin,
        `exec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(local).replaceAll('$', '\\$')}`,
      )
      const handed = (trap: string): [number | null, string] => {
        const code = `const { handOff } = await import(${JSON.stringify(HANDOFF)}); await handOff(${JSON.stringify(bin)}, [])`
        const p = Bun.spawnSync({
          cmd: ['sh', '-c', `${trap}exec "$0" -e "$1"`, process.execPath, code],
          env: { PATH: process.env['PATH'] ?? '' },
        })
        return [p.exitCode, p.stdout.toString().trim()]
      }
      expect(handed(`trap '' INT HUP; `)).toEqual([0, 'true true alive'])
      // CONTROL: started with neither ignored, the local vx dies of its own SIGINT.
      expect(handed('')[1]).toBe('')
    },
  )

  // A shell running `vx run` in a script stops on Ctrl-C only when its
  // child DIED of SIGINT; handed off, vx exited 130 and the script ran
  // its next line (cli.md § Exit codes: vx dies of the signal).
  it('dies of the stop signal the local vx died of', () => {
    const bin = path.join(root, 'dies', 'vx')
    exe(bin, 'kill -s "$1" $$\nexit 9')
    const handed = (sig: string) =>
      Bun.spawnSync({
        cmd: [
          process.execPath,
          '-e',
          `const { handOff } = await import(${JSON.stringify(HANDOFF)}); await handOff(${JSON.stringify(bin)}, [${JSON.stringify(sig)}])`,
        ],
        env: { PATH: process.env['PATH'] ?? '' },
      })
    // The local vx is this process (execve), so any signal it dies of is this one's.
    for (const sig of ['INT', 'TERM', 'HUP', 'USR1']) {
      const p = handed(sig)
      expect(`${p.exitCode} ${p.signalCode}`).toBe(`null SIG${sig}`)
    }
  })
})

// A compiled vx restarts a run with JSC's top JIT tier off (its compiles
// never paid back within a run), once, in a workspace whose lock is big
// enough for the tier to matter, and keeps the option and its mark out of
// every process it starts. Driven through `bun run`: the restart execs this
// Bun with the argv it was given.
describe('retierJit', () => {
  const printer = path.join(root, 'print-env.ts')
  writeFileSync(
    printer,
    `console.log(JSON.stringify([process.env.BUN_JSC_useFTLJIT ?? null, process.env.VX_JIT_TIERED ?? null]))\n`,
  )
  const workspace = (name: string, lockBytes: number): string => {
    const dir = path.join(root, name)
    mkdirSync(path.join(dir, '.vx'), { recursive: true })
    writeFileSync(path.join(dir, '.vx', 'workspace.ts'), 'export default {}\n')
    writeFileSync(path.join(dir, '.vx', 'projects.lock'), 'x'.repeat(lockBytes))
    return dir
  }
  const big = workspace('retier-big', RETIER_LOCK_BYTES)
  const small = workspace('retier-small', RETIER_LOCK_BYTES - 1)
  const restart = (
    env: Record<string, string>,
    compiled = true,
    verb = 'run',
    cwd = big,
  ): string => {
    const p = Bun.spawnSync({
      cmd: [
        process.execPath,
        '-e',
        `const { retierJit } = await import(${JSON.stringify(HANDOFF)}); await retierJit([${JSON.stringify(verb)}, ${JSON.stringify(printer)}], ${compiled}); console.log('not restarted')`,
      ],
      cwd,
      env: { PATH: process.env['PATH'] ?? '', ...env },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    return p.stdout.toString().trim()
  }

  it('restarts a compiled run with the top tier off, marked as set by vx', () => {
    expect(restart({})).toBe('["false","big"]')
  })

  it('leaves alone one the user set, a source run and a verb that runs no tasks', () => {
    expect(restart({ BUN_JSC_useFTLJIT: 'true' })).toBe('not restarted')
    expect(restart({}, false)).toBe('not restarted')
    expect(restart({}, true, 'show')).toBe('not restarted')
  })

  // A short run never reaches the tier: its restart was ~6 ms of a
  // 100-project nothing-changed run's 70.
  it('leaves alone a run in a workspace whose lock is under the size, or with none', () => {
    expect(restart({}, true, 'run', small)).toBe('not restarted')
    expect(restart({}, true, 'run', mkdtempSync(path.join(root, 'vx-no-ws-')))).toBe(
      'not restarted',
    )
  })

  it('once restarted, takes the option and its mark out of the environment', async () => {
    const was = [process.env['BUN_JSC_useFTLJIT'], process.env['VX_JIT_TIERED']] as const
    try {
      process.env['BUN_JSC_useFTLJIT'] = 'false'
      process.env['VX_JIT_TIERED'] = '1'
      await retierJit(['run'], true)
      expect('BUN_JSC_useFTLJIT' in process.env || 'VX_JIT_TIERED' in process.env).toBe(false)
    } finally {
      if (was[0] !== undefined) process.env['BUN_JSC_useFTLJIT'] = was[0]
      if (was[1] !== undefined) process.env['VX_JIT_TIERED'] = was[1]
    }
  })

  // The binary starts with a lazier JIT (--compile-jit-policy=16): 1,300
  // projects with nothing changed took ~5 % longer kept lazy (2026-12-02).
  it('puts the normal JIT policy back for a run in a workspace of the size, only there', async () => {
    const policy = spyOn(Bun.unsafe, 'setJITPolicy')
    const was = [process.env['BUN_JSC_useFTLJIT'], process.env['VX_JIT_TIERED']] as const
    const tiered = () => {
      process.env['BUN_JSC_useFTLJIT'] = 'false'
      process.env['VX_JIT_TIERED'] = '1'
    }
    try {
      tiered()
      await retierJit(['run'], true, small)
      tiered()
      await retierJit(['show'], true, big)
      tiered()
      await retierJit(['run'], false, big)
      expect(policy).not.toHaveBeenCalled()
      tiered()
      await retierJit(['run'], true, big)
      expect(policy.mock.calls).toEqual([[1]])
      // Its own restart found the lock big: no second look, in any directory.
      process.env['VX_JIT_TIERED'] = 'big'
      await retierJit(['run'], true, small)
      expect(policy.mock.calls).toEqual([[1], [1]])
      // One the user set: no restart, the policy still put back.
      delete process.env['VX_JIT_TIERED']
      process.env['BUN_JSC_useFTLJIT'] = 'true'
      await retierJit(['run'], true, big)
      await retierJit(['run'], true, small)
      expect(policy.mock.calls).toEqual([[1], [1], [1]])
      expect(process.env['BUN_JSC_useFTLJIT']).toBe('true')
    } finally {
      policy.mockRestore()
      if (was[0] === undefined) delete process.env['BUN_JSC_useFTLJIT']
      else process.env['BUN_JSC_useFTLJIT'] = was[0]
      if (was[1] === undefined) delete process.env['VX_JIT_TIERED']
      else process.env['VX_JIT_TIERED'] = was[1]
    }
  })
})
