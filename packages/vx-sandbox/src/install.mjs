// `@vzn/vx-sandbox install`: what a machine needs before `vx run` can run a sandboxed
// task. On Linux: bubblewrap, socat, strace and ripgrep, bwrap allowed its
// user namespaces, and a proof it runs. On macOS the sandbox is built in.
// A CI job runs it as a step before vx runs; the package's own bin
// (M 2026-12-20, as `playwright install` is Playwright's). Plain JavaScript
// on Node's API alone: `npx` runs it where neither vx nor Bun is installed.

import { spawn } from 'node:child_process'
import { accessSync, constants, existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

/** A refusal the bin prints as one line: no stack. Its own class, not
 *  core's, so the bin runs where no vx is installed (M 2026-12-20). */
export class InstallError extends Error {
  constructor(message, code = 'VX_E_REFUSED') {
    super(message)
    this.code = code
  }
}

/** @param {string} line */
const say = (line) => void process.stdout.write(`${line}\n`)

// bash: the runtime's own shell, which Alpine's images lack.
const PACKAGES = ['bash', 'bubblewrap', 'socat', 'strace', 'ripgrep']
const BINARIES = ['bash', 'bwrap', 'socat', 'strace', 'rg']

/** @type {import('./install.d.mts').Shell} */
const shell = (argv) =>
  new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'inherit', 'inherit'] })
    child.on('error', (err) => reject(new InstallError(`cannot run ${argv[0]}: ${err.message}`)))
    child.on('close', (code) => resolve(code ?? 1))
  })

/** On PATH, as `which` finds it: Node has no `which` of its own. Plus the
 *  sbin dirs a user's PATH often lacks: apparmor_parser lives there, and
 *  runs by sudo. @param {string} bin */
const which = (bin) =>
  [...(process.env['PATH'] ?? '').split(path.delimiter), '/usr/sbin', '/sbin'].some((dir) => {
    try {
      accessSync(path.join(dir, bin), constants.X_OK)
      return true
    } catch {
      return false
    }
  })

const userns = () => {
  try {
    return (
      readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1'
    )
  } catch {
    return false
  }
}

/** PID 1 is not an init: a container, as a Docker build step is. */
const inContainer = () => {
  try {
    return !['systemd', 'init', 'launchd'].includes(readFileSync('/proc/1/comm', 'utf8').trim())
  } catch {
    return true
  }
}

/** @param {import('./install.d.mts').SetupOptions} o */
export async function setup(o) {
  const print = o.print ?? ((l) => say(`@vzn/vx-sandbox install: ${l}`))
  const platform = o.platform ?? process.platform
  if (platform === 'darwin') {
    print('macOS has its sandbox built in; nothing to set up')
    return 0
  }
  if (platform !== 'linux') throw new InstallError(`${platform} has no vx sandbox`)
  const sh = o.sh ?? shell
  const has = o.has ?? which
  const sudo = (o.root ?? process.getuid?.() === 0) ? [] : ['sudo']
  /** @param {readonly string[]} argv */
  const run = async (argv) => {
    const full = [...sudo, ...argv]
    const code = await sh(full)
    if (code !== 0) throw new InstallError(`\`${full.join(' ')}\` exited ${code}`)
  }
  // Ubuntu updates itself in a machine's first minutes, holding apt's locks:
  // an install failed at once with nothing wrong. apt waits for dpkg's lock
  // when told to, but never for the lists', so an update is tried again.
  const wait = ['-o', 'DPkg::Lock::Timeout=300']
  /** @param {readonly string[]} argv */
  const update = async (argv) => {
    for (let tries = 1; ; tries++) {
      try {
        return await run(argv)
      } catch (err) {
        if (tries === 5) throw err
      }
      await (o.sleep ?? sleep)(5000 * tries)
    }
  }
  const missing = BINARIES.filter((b) => !has(b))
  if (missing.length > 0 && sudo.length > 0 && !has('sudo') && (has('apt-get') || has('apk')))
    throw new InstallError(
      `${missing.join(', ')} missing, and this user may not install ${PACKAGES.join(' ')}: run it as root, or install sudo`,
    )
  const debs = readdir(o.debs).filter((f) => f.endsWith('.deb'))
  // What the job's cache restored, else fetched: kept from an older
  // image, they may not install, and a set fetched where the image had a
  // package already holds no deb of it. By apt, which refuses such a set
  // whole: dpkg unpacked half of it, and apt then installed nothing more.
  const kept =
    missing.length > 0 &&
    debs.length > 0 &&
    has('apt-get') &&
    (await sh([
      ...sudo,
      'apt-get',
      'install',
      '-y',
      ...wait,
      '--no-download',
      ...debs.map((f) => path.join(o.debs, f)),
    ])) === 0 &&
    BINARIES.every((b) => has(b))
  if (missing.length > 0 && !kept) {
    if (has('apt-get')) {
      await run(['rm', '-rf', o.debs])
      // Only the distribution's own index: a third-party source (Chrome,
      // Microsoft on GitHub's images) serving a stale index failed
      // `apt-get update` before vx ran at all. Read past, never deleted: on a
      // dev machine those sources are the user's.
      const distro = '/etc/apt/sources.list.d/ubuntu.sources'
      await update(
        existsSync(distro)
          ? [
              'apt-get',
              'update',
              '-o',
              'Dir::Etc::SourceParts=-',
              '-o',
              `Dir::Etc::SourceList=${distro}`,
              // The lists of the sources left out are theirs to keep.
              '-o',
              'APT::Get::List-Cleanup=0',
            ]
          : ['apt-get', 'update'],
      )
      await mkdir(path.join(o.debs, 'partial'), { recursive: true })
      await run([
        'apt-get',
        'install',
        '-y',
        ...wait,
        '-o',
        `Dir::Cache::Archives=${o.debs}`,
        '-o',
        'APT::Keep-Downloaded-Packages=true',
        ...PACKAGES,
      ])
      await run(['rm', '-rf', path.join(o.debs, 'partial'), path.join(o.debs, 'lock')])
      // By id: a container's root has no name in Bun's userInfo ("unknown",
      // which chown refused); root itself owns what apt-get wrote.
      if (sudo.length > 0)
        await run(['chown', '-R', `${process.getuid?.()}:${process.getgid?.()}`, o.debs])
    } else if (has('apk')) {
      await run(['apk', 'add', '--no-cache', ...PACKAGES])
    } else {
      throw new InstallError(
        `${missing.join(', ')} missing and no apt-get or apk to install ${PACKAGES.join(' ')}`,
      )
    }
  }
  // Ubuntu 24+ lets a program make user namespaces only under an AppArmor
  // profile granting `userns` (discourse.ubuntu.com/t/58007). Ubuntu 26 ships
  // bwrap-userns-restrict instead, which strips the capabilities of the
  // namespace nested in bwrap's, where the sandbox applies seccomp: every
  // sandboxed task failed "nested userns is capability-restricted". bwrap gets
  // the plain profile in its place.
  // A Docker image's build has no apparmor_parser and no AppArmor of its
  // own to change: the same one command installs the packages there too
  // (M 2026-12-20: one command, a dev machine, CI and a Dockerfile alike).
  if ((o.restricted ?? userns)() && has('apparmor_parser')) {
    if (existsSync('/etc/apparmor.d/bwrap-userns-restrict')) {
      await run(['apparmor_parser', '-R', '/etc/apparmor.d/bwrap-userns-restrict'])
      await run(['rm', '/etc/apparmor.d/bwrap-userns-restrict'])
    }
    // A fresh directory, only this user's: at tmpdir/vx-bwrap-<pid>.apparmor,
    // a guessable name, a planted symlink took the write and root copied
    // whatever that file held into /etc/apparmor.d.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-bwrap-'))
    try {
      const profile = path.join(dir, 'bwrap.apparmor')
      await writeFile(
        profile,
        'abi <abi/4.0>,\ninclude <tunables/global>\nprofile bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,\n}\n',
      )
      await run(['cp', profile, '/etc/apparmor.d/bwrap'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
    await run(['apparmor_parser', '-r', '/etc/apparmor.d/bwrap'])
  }
  // Kept in the checkout (GitLab caches only under it), a root task's `**`
  // keyed the debs: a job that had them missed every hit saved without them.
  if (existsSync(o.debs)) await writeFile(path.join(o.debs, '.gitignore'), '*\n')
  // The proof, named here rather than as every sandboxed task's failure
  // later. A container (a Docker build step: no user namespace) is where
  // tasks may run later, under other flags: said, not failed (M 2026-12-20:
  // one command for a Dockerfile too). A machine, booted by an init, fails.
  const code = await sh([
    'bwrap',
    '--ro-bind',
    '/',
    '/',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '/bin/true',
  ])
  const why =
    code === 0 ? await (o.prove ?? prove)(sh) : `bwrap cannot start a sandbox here (exit ${code})`
  if (why !== undefined) {
    if (!(o.container ?? inContainer)())
      throw new InstallError(`installed, but ${why}: vx cannot sandbox a task on this machine`)
    print(`installed, but ${why}: where tasks run, the container must allow user namespaces`)
    return 0
  }
  print('the sandbox runs on this machine')
  return 0
}

/**
 * Why the runtime tasks run under cannot start one here, though bare bwrap
 * starts: it needs more (a namespace nested in bwrap's, a kernel it knows).
 * Undefined where it can, and where it is not installed (the action runs
 * these files alone).
 * @type {import('./install.d.mts').Prove}
 */
const prove = async (sh) => {
  let srt
  try {
    srt = (await import('@anthropic-ai/sandbox-runtime')).SandboxManager
  } catch {
    return undefined
  }
  if (!srt.isSupportedPlatform())
    return `the sandbox runtime takes this kernel for WSL 1 by its name (${os.release()})`
  try {
    await srt.initialize({
      network: { allowedDomains: [], deniedDomains: [] },
      filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
    })
    const code = await sh(['bash', '-c', await srt.wrapWithSandbox('true')])
    return code === 0 ? undefined : `a sandboxed true failed (exit ${code})`
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  } finally {
    await srt.reset()
  }
}

/** @param {string} dir @returns {string[]} */
function readdir(dir) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/** The bin: `@vzn/vx-sandbox install [--debs <dir>]`
 *  (M 2026-12-20, as `playwright install` is Playwright's). */
/** @param {readonly string[]} argv */
export async function runInstall(argv) {
  const usage = 'Usage: @vzn/vx-sandbox install [--debs <dir>]'
  // Asked for, the usage is an answer: `--help` exited 1.
  if (argv.includes('--help') || argv.includes('-h')) {
    say(usage)
    return 0
  }
  // The bare usage said nothing of what was wrong with the line typed.
  /** @param {string} what @returns {never} */
  const wrong = (what) => {
    throw new InstallError(`${what}\n${usage}`, 'VX_E_USAGE')
  }
  // Kept where a CI cache can save it: a hit installs the packages from it,
  // no index fetch (14 to 52 s).
  let debs = path.join(os.homedir(), '.cache', 'vx', 'setup-debs')
  if (argv[0] !== 'install')
    wrong(argv[0] === undefined ? 'name a command: install' : `unknown command: ${argv[0]}`)
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] !== '--debs') wrong(`unknown argument: ${argv[i]}`)
    if (argv[i + 1] === undefined) wrong('--debs needs a directory')
    // A folder of vx's own inside the one named: `setup` empties it as root,
    // installs every .deb it holds, and hides it from git.
    debs = path.join(path.resolve(String(argv[++i])), 'vx-setup-debs')
  }
  await mkdir(debs, { recursive: true })
  return setup({ debs })
}
