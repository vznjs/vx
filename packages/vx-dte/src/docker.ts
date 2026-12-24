// `docker()`: each worker a container on this machine, held to its size's
// cores and memory, in a fresh clone made inside it of the tracked files
// as the run sees them, sharing this machine's store. The relay
// is the run's own on loopback; a container reaches it through the host's
// network on Linux and through `host.docker.internal` elsewhere.

import { mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { refuseUnknownOptions, UserError, type PluginOptionKinds } from '@vzn/vx'
import { loopbackRelay, reasons, repoEnv } from './host.js'
import type { DteAdapter } from './plugin.js'

export interface DockerOptions {
  /** An image with Bun and git, such as one built `FROM oven/bun` with git added. */
  readonly image: string
  /** A shell line the clone runs before its worker starts, such as `bun install`. */
  readonly prepare?: string
}

const KEYS: PluginOptionKinds<DockerOptions> = { image: 'string', prepare: 'string' }

export function docker(options: DockerOptions): DteAdapter {
  refuseUnknownOptions('docker()', options, KEYS)
  // A bare `docker()` read `options.image` off undefined: a TypeError, a crash.
  if (typeof options?.image !== 'string' || options.image === '') {
    throw new UserError(
      "docker() needs image: one with Bun and git, such as 'oven/bun:1.4' plus git",
    )
  }
  let relay: { url: string; stop(): void } | undefined
  const workers = new Map<string, ReturnType<typeof Bun.spawn>>()
  const linux = process.platform === 'linux'
  let closed = false
  const why = reasons()

  return {
    // Each run asks for one (`vx watch` runs again): a new run, on the tree as it is now.
    async relay() {
      closed = false
      relay = await loopbackRelay()
      return relay.url
    },

    async spawn(a) {
      const git = (...args: string[]): string => {
        const r = Bun.spawnSync(['git', ...args], {
          cwd: a.workspaceRoot,
          env: repoEnv(a.workspaceRoot),
          stderr: 'pipe',
        })
        if (r.exitCode !== 0) throw new Error(`git ${args[0]}: ${r.stderr.toString().trim()}`)
        return r.stdout.toString().trim()
      }
      const top = git('rev-parse', '--show-toplevel')
      // A linked worktree's `.git` is a file naming a folder of the main
      // checkout, which no container sees: that one is mounted for it.
      const common = git('rev-parse', '--path-format=absolute', '--git-common-dir')
      const linked = common !== path.join(top, '.git')
      const src = linked ? '/src.git' : '/src'
      // The tracked files as the run saw them at its start, uncommitted
      // changes too: a clone holds only refs, so the commit is fetched by its id.
      const sha = a.commit
      // git names the real path: through a link (macOS's /tmp) the relative one climbed out.
      const rel = path.relative(top, realpathSync(a.workspaceRoot)) || '.'
      // The store is keyed by the repository's identity, its origin: the
      // clone's would be /src, a store of its own the run never reads.
      const origin = Bun.spawnSync(['git', 'remote', 'get-url', 'origin'], {
        cwd: a.workspaceRoot,
        env: repoEnv(a.workspaceRoot),
        stderr: 'ignore',
      })
        .stdout.toString()
        .trim()
      // On Linux a container's root writes the store as root; as this user
      // it has no home but /tmp, where the store is mounted instead.
      const uid = process.getuid?.() ?? 0
      const asUser = linux && uid !== 0
      const work = asUser ? '/tmp/work' : '/work'
      const script = [
        'set -e',
        `git clone -q ${src} ${work}`,
        `cd ${work}`,
        origin === '' ? 'git remote remove origin' : `git remote set-url origin ${quote(origin)}`,
        `git fetch -q --upload-pack='git -c uploadpack.allowAnySHA1InWant=true upload-pack' ${src} ${sha}`,
        `git checkout -q --detach ${sha}`,
        // The snapshot's commit is no one's: a task that reads the commit id
        // gets the checkout's own, with the changed files showing as changed.
        ...(a.head === undefined ? [] : [`git reset -q --soft ${a.head}`]),
        `cd ${quote(rel)}`,
        // On stderr, which names why a container failed: pnpm prints an install's error on stdout.
        ...(options.prepare === undefined ? [] : ['{', options.prepare, '} >&2']),
        'exec ./node_modules/.bin/vx dte worker',
      ].join('\n')
      // This machine's store and cache dir at their own paths, shared by
      // every worker: what a worker saves, the run reads.
      const home = process.env['HOME'] || homedir()
      const xdg = process.env['XDG_CACHE_HOME']
      // Core's `<cache home>/vx` (`resolveStoreRoot` keeps the stores in
      // it). Mounted whole: a mount at `vx/stores` makes `vx` in the
      // container as root, and core refuses a store level another user owns.
      const base =
        xdg && path.isAbsolute(xdg)
          ? xdg
          : !path.isAbsolute(home)
            ? undefined
            : process.platform === 'darwin'
              ? path.join(home, 'Library', 'Caches')
              : path.join(home, '.cache')
      const store = base === undefined ? undefined : path.join(base, 'vx')
      if (store !== undefined)
        mkdirSync(path.join(store, 'stores'), { recursive: true, mode: 0o700 })
      const mounts = store === undefined ? [] : [store]
      const cacheEnv: Record<string, string> = {}
      if (a.cacheDir !== undefined) {
        mkdirSync(a.cacheDir, { recursive: true })
        mounts.push(a.cacheDir)
        cacheEnv['VX_CACHE_DIR'] = a.cacheDir
      }
      const inHome = asUser ? '/tmp' : home
      const env = {
        ...a.env,
        HOME: inHome,
        XDG_CACHE_HOME: path.join(inHome, '.cache'),
        ...cacheEnv,
        ...(linux ? {} : { VX_DTE_RELAY: a.relay.replace('127.0.0.1', 'host.docker.internal') }),
        // The checkout is the host's, owned by another user than the container's.
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'safe.directory',
        GIT_CONFIG_VALUE_0: '*',
      }
      const name = `vx-dte-${process.pid}-${a.index}`
      const proc = Bun.spawn(
        [
          'docker',
          'run',
          '--rm',
          '--name',
          name,
          '--cpus',
          String(a.cpu),
          '--memory',
          `${a.memory}b`,
          ...(linux ? ['--network', 'host'] : []),
          '--volume',
          `${top}:/src:ro`,
          ...(linked ? ['--volume', `${common}:${src}:ro`] : []),
          ...(asUser ? ['--user', `${uid}:${process.getgid?.() ?? uid}`] : []),
          ...mounts.flatMap((m) => [
            '--volume',
            `${m}:${m === store ? path.join(inHome, '.cache', 'vx') : m}`,
          ]),
          ...Object.keys(env).flatMap((k) => ['--env', k]),
          options.image,
          'sh',
          '-c',
          script,
        ],
        { env: { ...process.env, ...env }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' },
      )
      workers.set(name, proc)
      void (async () => {
        const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
        workers.delete(name)
        if (!closed) a.exited(await why(`exited ${code}`, a.id, err))
      })()
    },

    async close() {
      closed = true
      // The relay closing the run tells each worker to leave; a container
      // still up after the grace is removed.
      relay?.stop()
      relay = undefined
      const left = [...workers]
      await Promise.race([Promise.all(left.map(([, p]) => p.exited)), Bun.sleep(2_000)])
      const up = left.filter(([name]) => workers.has(name)).map(([name]) => name)
      if (up.length > 0)
        Bun.spawnSync(['docker', 'rm', '-f', ...up], { stdout: 'ignore', stderr: 'ignore' })
    },
  }
}

const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`
