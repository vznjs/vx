// `@vzn/vx-sandbox install` (M 2026-12-20): a step before vx runs, the
// package's own bin, not a vx verb. What it runs, by machine.
import { afterAll, expect, it } from 'bun:test'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runInstall, setup, type SetupOptions } from '../src/install.mjs'

const made: string[] = []
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true })
})
/** A fresh directory under TMPDIR, removed after the file. */
const tmp = (prefix: string): string => {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix))
  made.push(d)
  return d
}

function machine(
  o: Partial<SetupOptions> & { bins?: string[]; probe?: number; dpkg?: number } = {},
) {
  const ran: string[] = []
  const bins = new Set(o.bins ?? ['bash', 'bwrap', 'socat', 'strace', 'rg', 'sudo'])
  const debs = o.debs ?? tmp('vx-setup-')
  const go = () =>
    setup({
      debs,
      platform: 'linux',
      root: false,
      restricted: () => false,
      print: () => {},
      prove: async () => undefined,
      sleep: async () => {},
      ...o,
      has: (b) => bins.has(b),
      sh: async (argv) => {
        ran.push(argv.join(' '))
        if (argv.includes('/bin/true')) return o.probe ?? 0
        if (!argv.includes('--no-download')) return 0
        // An installed deb brings its binary.
        if ((o.dpkg ?? 0) === 0)
          for (const a of argv) {
            const pkg = /([a-z]+)\.deb$/.exec(a)?.[1]
            if (pkg !== undefined) bins.add(BIN_OF[pkg] ?? pkg)
          }
        return o.dpkg ?? 0
      },
    })
  return { ran, go, debs }
}

const BIN_OF: Record<string, string> = { bubblewrap: 'bwrap', ripgrep: 'rg' }
const KEPT = ['bubblewrap', 'socat', 'strace', 'ripgrep']

const PROBE = 'bwrap --ro-bind / / --proc /proc --dev /dev /bin/true'

it('a runner with the runtime installed only proves it', async () => {
  const m = machine()
  expect(await m.go()).toBe(0)
  expect(m.ran).toEqual([PROBE])
})

it('macOS has its sandbox built in: nothing runs', async () => {
  const m = machine({ platform: 'darwin', bins: [] })
  expect(await m.go()).toBe(0)
  expect(m.ran).toEqual([])
})

it('installs from apt by sudo and keeps the packages', async () => {
  const m = machine({ bins: ['bash', 'sudo', 'apt-get'] })
  expect(await m.go()).toBe(0)
  const apt = m.ran.filter((c) => c.includes('apt-get'))
  expect(apt[0]).toStartWith('sudo apt-get update')
  expect(apt.slice(1)).toEqual([
    `sudo apt-get install -y -o DPkg::Lock::Timeout=300 -o Dir::Cache::Archives=${m.debs} -o APT::Keep-Downloaded-Packages=true bash bubblewrap socat strace ripgrep`,
  ])
  expect(m.ran.at(-1)).toBe(PROBE)
})

// M 2026-12-20: one command, the same on a dev machine. It deleted every
// third-party apt source (Chrome's, Microsoft's) to dodge a stale index:
// on a dev machine those are the user's. Now only read past.
it('changes no apt source and no man-db setting of the machine', async () => {
  const m = machine({ bins: ['bash', 'sudo', 'apt-get'] })
  await m.go()
  expect(m.ran.filter((c) => /\bfind\b|man-db/.test(c))).toEqual([])
})

// A container's root has no name in Bun's userInfo: `chown -R unknown`
// failed `@vzn/vx-sandbox install` after a whole install (2026-11-23).
it('gives the fetched packages back to the job by id, and as root leaves them', async () => {
  const bySudo = machine({ bins: ['bash', 'sudo', 'apt-get'] })
  await bySudo.go()
  expect(bySudo.ran).toContain(
    `sudo chown -R ${process.getuid!()}:${process.getgid!()} ${bySudo.debs}`,
  )
  const asRoot = machine({ bins: ['bash', 'apt-get'], root: true })
  expect(await asRoot.go()).toBe(0)
  expect(asRoot.ran.filter((c) => c.startsWith('chown'))).toEqual([])
})

// A user with no sudo rights, or none without a terminal, saw only
// "`rm -rf <debs>` exited 1": sudo failed, not the command it named.
it('a failed step names it as run, sudo included', async () => {
  const debs = tmp('vx-setup-')
  const go = setup({
    debs,
    platform: 'linux',
    root: false,
    restricted: () => false,
    print: () => {},
    has: (b) => b === 'apt-get' || b === 'sudo',
    sh: async (argv) => (argv[0] === 'sudo' ? 1 : 0),
  })
  await expect(go).rejects.toThrow(`\`sudo rm -rf ${debs}\` exited 1`)
})

// Ubuntu updating itself after a boot holds apt's lists for a while.
it('tries the index again while something else holds it, a few times only', async () => {
  const go = async (busy: number) => {
    let updates = 0
    const slept: number[] = []
    const code = await setup({
      debs: tmp('vx-setup-'),
      platform: 'linux',
      root: true,
      restricted: () => false,
      print: () => {},
      prove: async () => undefined,
      has: (b) => b === 'apt-get',
      sleep: async (ms) => void slept.push(ms),
      sh: async (argv) => (argv[1] === 'update' && ++updates <= busy ? 100 : 0),
    }).catch((err: Error) => err.message)
    return { code, updates, slept }
  }
  expect(await go(2)).toEqual({ code: 0, updates: 3, slept: [5000, 10000] })
  const never = await go(Infinity)
  expect([never.updates, String(never.code)]).toEqual([5, expect.stringContaining('exited 100')])
})

it('installs the kept packages with no index fetch, as root without sudo', async () => {
  const m = machine({ bins: ['bash', 'sudo', 'apt-get'], root: true })
  for (const p of KEPT) writeFileSync(path.join(m.debs, `${p}.deb`), '')
  expect(await m.go()).toBe(0)
  const [dpkg, ...rest] = m.ran
  expect(dpkg!.split(' ').toSorted()).toEqual(
    [
      'apt-get',
      'install',
      '-y',
      '-o',
      'DPkg::Lock::Timeout=300',
      '--no-download',
      ...KEPT.map((p) => path.join(m.debs, `${p}.deb`)),
    ].toSorted(),
  )
  expect(rest).toEqual([PROBE])
})

// A kept set holds only what its fetch installed: socat already on that
// image left no socat.deb, and on an image without it setup said the
// sandbox runs while socat stayed missing.
it('fetches anew when the kept packages leave a binary missing', async () => {
  const m = machine({ bins: ['bash', 'sudo', 'apt-get'], root: true })
  writeFileSync(path.join(m.debs, 'bubblewrap.deb'), '')
  expect(await m.go()).toBe(0)
  expect(m.ran.slice(0, 2)).toEqual([
    `apt-get install -y -o DPkg::Lock::Timeout=300 --no-download ${path.join(m.debs, 'bubblewrap.deb')}`,
    `rm -rf ${m.debs}`,
  ])
  expect(m.ran.some((c) => c.startsWith('apt-get update'))).toBe(true)
})

it('fetches anew when the kept packages do not install', async () => {
  const m = machine({ bins: ['bash', 'sudo', 'apt-get'], dpkg: 1 })
  writeFileSync(path.join(m.debs, 'bubblewrap.deb'), '')
  await m.go()
  expect(m.ran.slice(0, 2)).toEqual([
    `sudo apt-get install -y -o DPkg::Lock::Timeout=300 --no-download ${path.join(m.debs, 'bubblewrap.deb')}`,
    `sudo rm -rf ${m.debs}`,
  ])
  expect(m.ran.some((c) => c.startsWith('sudo apt-get update'))).toBe(true)
})

// GitLab's debs sit in the checkout (its cache keeps only paths there),
// and a root task's `**` keyed them as inputs.
it('git ignores the kept packages, so no task keys them', async () => {
  const m = machine({ bins: ['bash', 'sudo', 'apt-get'] })
  await m.go()
  expect(readFileSync(path.join(m.debs, '.gitignore'), 'utf8')).toBe('*\n')
})

it('an Alpine job installs by apk', async () => {
  const m = machine({ bins: ['bash', 'apk'], root: true })
  await m.go()
  expect(m.ran[0]).toBe('apk add --no-cache bash bubblewrap socat strace ripgrep')
})

// A cache a Debian job saved restores its debs on an Alpine job, which
// has no dpkg: spawning it threw, and setup crashed before apk ran.
it('an Alpine job skips kept debs it has no dpkg to install', async () => {
  const m = machine({ bins: ['bash', 'apk'], root: true })
  writeFileSync(path.join(m.debs, 'bubblewrap.deb'), '')
  expect(await m.go()).toBe(0)
  expect(m.ran[0]).toBe('apk add --no-cache bash bubblewrap socat strace ripgrep')
})

it('names what is missing when nothing can install it', async () => {
  const m = machine({ bins: ['bwrap'] })
  await expect(m.go()).rejects.toThrow('bash, socat, strace, rg missing and no apt-get or apk')
})

// `spawn sudo ENOENT` with a stack, in an image whose user is not root (2026-12-22).
it('a user who may not install is told so before anything runs', async () => {
  const m = machine({ bins: ['bash', 'apt-get'] })
  await expect(m.go()).rejects.toThrow(
    'bwrap, socat, strace, rg missing, and this user may not install bash bubblewrap socat strace ripgrep: run it as root, or install sudo',
  )
  expect(m.ran).toEqual([])
})

// Bare bwrap started where the runtime does not, and every task then failed
// after a step that said the sandbox runs (2026-12-22).
it('proves with the runtime the tasks run under', async () => {
  const refused = { prove: async () => 'the runtime cannot' }
  await expect(machine({ ...refused, container: () => false }).go()).rejects.toThrow(
    'installed, but the runtime cannot: vx cannot sandbox a task on this machine',
  )
  const said: string[] = []
  const inside = machine({ ...refused, container: () => true, print: (l) => said.push(l) })
  expect(await inside.go()).toBe(0)
  expect(said).toEqual([
    'installed, but the runtime cannot: where tasks run, the container must allow user namespaces',
  ])
})

it('lets bwrap make user namespaces where AppArmor restricts them', async () => {
  const m = machine({
    restricted: () => true,
    bins: ['bash', 'bwrap', 'socat', 'strace', 'rg', 'apparmor_parser'],
  })
  await m.go()
  expect(m.ran.slice(-3)).toEqual([
    expect.stringMatching(/^sudo cp .*vx-bwrap-\w+\/bwrap\.apparmor \/etc\/apparmor\.d\/bwrap$/),
    'sudo apparmor_parser -r /etc/apparmor.d/bwrap',
    PROBE,
  ])
})

// The profile went to tmpdir/vx-bwrap-<pid>.apparmor, a name anyone on the
// machine could guess: a symlink planted there had the write follow it,
// and root then copied whatever that file held into /etc/apparmor.d.
it("writes the profile where no one else's file can stand, and removes it", async () => {
  const victim = path.join(tmp('vx-setup-victim-'), 'victim')
  writeFileSync(victim, 'ORIGINAL\n')
  const planted = path.join(os.tmpdir(), `vx-bwrap-${process.pid}.apparmor`)
  rmSync(planted, { force: true })
  symlinkSync(victim, planted)
  const copied: { from: string; profile: string }[] = []
  try {
    await setup({
      debs: tmp('vx-setup-'),
      platform: 'linux',
      root: true,
      restricted: () => true,
      print: () => {},
      has: () => true,
      sh: async (argv) => {
        if (argv[0] === 'cp')
          copied.push({ from: argv[1]!, profile: readFileSync(argv[1]!, 'utf8') })
        return 0
      },
    })
  } finally {
    rmSync(planted, { force: true })
  }
  expect(readFileSync(victim, 'utf8')).toBe('ORIGINAL\n')
  expect(copied.map((c) => c.profile)).toEqual([expect.stringContaining('userns,')])
  expect(existsSync(copied[0]!.from)).toBe(false)
})

// A Docker image's build step (M 2026-12-20: "People can that built into
// docker image they use"; one command everywhere): root, no apparmor_parser,
// no user namespace, maybe a restricted host. The packages install, and the
// step passes, saying bwrap cannot start there.
it('installs in a Docker build: no AppArmor change, and a sandbox that cannot start is said', async () => {
  const said: string[] = []
  const m = machine({
    bins: ['apt-get'],
    root: true,
    restricted: () => true,
    probe: 1,
    container: () => true,
    print: (l) => said.push(l),
  })
  expect(await m.go()).toBe(0)
  expect(m.ran.some((r) => r.startsWith('apt-get install'))).toBe(true)
  expect(m.ran.filter((r) => r.includes('apparmor'))).toEqual([])
  expect(m.ran.some((r) => r.startsWith('sudo'))).toBe(false)
  expect(said.at(-1)).toBe(
    'installed, but bwrap cannot start a sandbox here (exit 1): where tasks run, the container must allow user namespaces',
  )
})

// Said, not failed, only in a container: on a machine (a CI runner, a dev
// box) the step names the cause before every sandboxed task fails on it.
it('fails, named, on a machine where bwrap cannot start a sandbox', async () => {
  const m = machine({ probe: 1, container: () => false })
  expect(await m.go().catch((e: Error) => e.message)).toBe(
    'installed, but bwrap cannot start a sandbox here (exit 1): vx cannot sandbox a task on this machine',
  )
})

it('runs only `install`, takes only --debs, and says what is wrong', async () => {
  const cases: [string[], string][] = [
    [[], 'name a command: install'],
    [['install-deps'], 'unknown command: install-deps'],
    [['setup'], 'unknown command: setup'],
    [['--debs', 'x'], 'unknown command: --debs'],
    [['install', '--debs'], '--debs needs a directory'],
    [['install', '--x'], 'unknown argument: --x'],
    [['install', 'github'], 'unknown argument: github'],
  ]
  for (const [argv, said] of cases) {
    const err = await runInstall(argv).catch((e: unknown) => e)
    // A usage refusal, as core's are, for a reader of the JSON.
    expect([(err as Error).message, (err as { code?: string }).code]).toEqual([
      `${said}\nUsage: @vzn/vx-sandbox install [--debs <dir>]`,
      'VX_E_USAGE',
    ])
  }
})

it('prints its usage for --help and exits 0', async () => {
  const printed: string[] = []
  const write = process.stdout.write
  process.stdout.write = ((chunk: string) => printed.push(chunk) > 0) as typeof write
  try {
    for (const argv of [['--help'], ['install', '-h'], ['install', '--debs', 'x', '--help']])
      expect(await runInstall(argv)).toBe(0)
  } finally {
    process.stdout.write = write
  }
  expect(printed.map(Bun.stripANSI)).toEqual(
    Array(3).fill('Usage: @vzn/vx-sandbox install [--debs <dir>]\n'),
  )
})

// M 2026-12-20: "It should work without vx". The bin and what it imports,
// copied where no package is installed, answer as they do here.
it('runs with no vx installed', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vx-sandbox-bin-'))
  try {
    for (const f of ['bin.mjs', 'install.mjs']) {
      const src = readFileSync(path.join(import.meta.dir, '..', 'src', f), 'utf8')
      // Node's API alone: `npx` runs it where Bun is not installed.
      expect([f, /\bBun\.|@vzn\/vx['/]/.test(src)]).toEqual([f, false])
      cpSync(path.join(import.meta.dir, '..', 'src', f), path.join(dir, f))
    }
    mkdirSync(path.join(dir, 'node_modules'))
    const run = (...args: string[]) => {
      const p = Bun.spawnSync([process.execPath, path.join(dir, 'bin.mjs'), ...args], { cwd: dir })
      return [p.exitCode, p.stdout.toString(), p.stderr.toString()]
    }
    expect(run('install', '--help')).toEqual([
      0,
      'Usage: @vzn/vx-sandbox install [--debs <dir>]\n',
      '',
    ])
    expect(run('setup')).toEqual([
      1,
      '',
      '@vzn/vx-sandbox install: unknown command: setup\nUsage: @vzn/vx-sandbox install [--debs <dir>]\n',
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
