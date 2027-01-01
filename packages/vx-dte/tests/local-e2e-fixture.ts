// The workspace a distributed run on `local()` is tested in, end to end:
// the workers are processes in their own git worktrees, joined through the
// adapter's loopback relay. Its tests are split over two files, each a
// task of its own, so neither is the run's longest.

import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect } from 'bun:test'

export const DTE = path.resolve(import.meta.dir, '..', 'src', 'index.ts')
export const LOCAL = path.resolve(import.meta.dir, 'local-adapter.ts')
export const CORE_BIN = path.resolve(import.meta.dir, '../node_modules/.bin/vx')
export const CORE_INDEX = Bun.fileURLToPath(import.meta.resolve('@vzn/vx'))
// Relative, as this package's test task sets it: each worker's worktree
// must still share the run's store.
process.env['VX_CACHE_DIR'] = '.vx/cache'
export let root = ''

/** A fresh workspace of every fixture project, committed and locked: `root`. */
export async function setup(): Promise<void> {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-e2e-'))
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'ws', private: true }),
    '.gitignore': 'out\n.vx/cache\n',
    '.vx/workspace.mjs': `import { dte } from ${JSON.stringify(DTE)}
import { local } from ${JSON.stringify(LOCAL)}
export default { plugins: [dte({ workers: { linux: { machines: { small: { max: 2, cpu: 1, memory: '1GB' } } } }, adapter: local() })] }
`,
    'a/vx.config.mjs': `export default { name: 'a', tasks: { gen: {
  exec: { command: 'mkdir -p out && echo made > out/a.txt' },
  inputs: { files: ['vx.config.mjs'] },
  outputs: { files: ['out/**'] },
  cache: true,
}, ro: {
  exec: { command: 'mkdir -p out && echo far > out/ro.txt', remote: 'only' },
  inputs: { files: ['vx.config.mjs'] },
  outputs: { files: ['out/ro.txt'] },
  cache: true,
} } }
`,
    // The marker lives outside every worktree, so the worker that runs the
    // task again sees the first one started it: in its own worktree it
    // slept the 60 s out (80 s of this file's 111 s).
    'b/vx.config.mjs': `const once = ${JSON.stringify(path.join(root, 'once'))}
export default { name: 'b', tasks: {
  use: {
    dependsOn: ['a#gen'],
    exec: { command: 'mkdir -p out && cat ../a/out/a.txt > out/b.txt && pwd > out/where.txt && echo used' },
    inputs: { files: ['vx.config.mjs'] },
    outputs: { files: ['out/**'] },
    cache: true,
  },
  fail: { exec: { command: 'echo oops >&2; exit 3' } },
  trap: {
    exec: { command: "trap 'exit 0' TERM; echo > t.txt; sleep 10 & wait", timeout: '1s' },
    inputs: { files: ['vx.config.mjs'] },
    outputs: { files: ['t.txt'] },
    cache: true,
  },
  far: { dependsOn: ['a#ro'], exec: { command: 'cat ../a/out/ro.txt' } },
  away: {
    exec: { command: 'rm -f away && ln -s / away' },
    inputs: { files: ['vx.config.mjs'] },
    outputs: { files: ['away/**'] },
    cache: true,
  },
  bg: {
    exec: { command: 'echo a > bg.txt && (sleep 1; echo late > late.txt) &' },
    inputs: { files: ['vx.config.mjs'] },
    outputs: { files: ['bg.txt'] },
    cache: true,
  },
  timed: { exec: { command: 'sleep 0.5 && echo timed-ok', timeout: '2s' } },
  halt: {
    exec: {
      command: "trap 'exit 0' TERM; echo > h.txt; if [ x$VX_E2E_HALT = x1 ]; then touch halt.started; sleep 30 & wait; fi",
      env: { passThrough: ['VX_E2E_HALT'] },
    },
    inputs: { files: ['vx.config.mjs'] },
    outputs: { files: ['h.txt'] },
    cache: true,
  },
  slow: { exec: { command: 'touch started && sleep 60' } },
  // Fails its first attempt and passes its retry, saying where each ran.
  // The attempt fails once \`beside\` runs, so a second worker is there:
  // one failing first, on a loaded machine, was retried where it failed.
  flake: { exec: {
    command: 'pwd >> ' + ${JSON.stringify(path.join(root, 'flake.log'))} + ' && if [ ! -e ' + ${JSON.stringify(path.join(root, 'flaked'))} + ' ]; then touch ' + ${JSON.stringify(path.join(root, 'flaked'))} + '; i=0; while [ ! -e ' + ${JSON.stringify(path.join(root, 'beside.started'))} + ' ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done; exit 1; fi',
    retries: 1,
  } },
  beside: { exec: { command: 'touch ' + ${JSON.stringify(path.join(root, 'beside.started'))} + ' && sleep 3' } },
  once: { exec: { command: 'if [ -e ' + once + ' ]; then echo again; else touch ' + once + ' && sleep 60; fi' } },
  env: { exec: {
    command: 'echo "shown=\${VX_E2E_SHOWN:-none} hidden=\${VX_E2E_HIDDEN:-none}"',
    env: { passThrough: ['VX_E2E_SHOWN'] },
  } },
  pat: {
    exec: { command: 'echo "auth=$VX_E2E_PAT"', env: { passThrough: ['VX_E2E_PAT'], secret: ['VX_E2E_PAT'] } },
    inputs: { files: ['vx.config.mjs'] },
    outputs: { files: [] },
    cache: true,
  },
} }
`,
    // A server its tests need where they run: each start says where.
    's/vx.config.mjs': `const log = ${JSON.stringify(path.join(root, 'servers.log'))}
const t = (n) => ({ dependsOn: ['srv'], exec: { command: 'test -e up && echo saw' + n } })
// Two shards long enough to run at once, so on two machines.
const shard = (n) => ({ dependsOn: ['srv'], exec: { command: 'test -e up && sleep 3 && echo shard' + n } })
// A server one task uses, and a task after it that waits to see it gone.
const pid = ${JSON.stringify(path.join(root, 'used.pid'))}
const gone = 'p=$(cat ' + pid + '); for i in $(seq 50); do kill -0 $p 2>/dev/null || { echo server-gone; exit 0; }; sleep 0.1; done; echo server-alive'
export default { name: 's', tasks: {
  srv: { exec: { command: 'echo "$PWD" >> ' + log + ' && sleep 0.3 && touch up && echo up && exec sleep 60', persistent: { readyWhen: 'up' } } },
  t1: t(1), t2: t(2), t3: t(3), shard1: shard(1), shard2: shard(2),
  used: { exec: { command: 'echo $$ > ' + pid + ' && echo up && exec sleep 60', persistent: { readyWhen: 'up' } } },
  user: { dependsOn: ['used'], exec: { command: 'true' } },
  after: { dependsOn: ['user'], exec: { command: gone } },
  // A server that keeps a core busy only while a dependant asks it (the
  // file busy), and a dependant that uses none of its own.
  // The dependant holds it busy until it has burned 4 s of CPU, read off
  // /proc: a 4 s wall on a loaded machine gave it too little to charge.
  hot: { exec: { command: 'echo $$ > hot.pid && echo up && exec sh -c "while :; do [ -e busy ] || sleep 0.05; done"', persistent: { readyWhen: 'up' } } },
  calm: { dependsOn: ['hot'], exec: { command: 'touch busy; p=$(cat hot.pid); c=$(($(getconf CLK_TCK) * 4)); n=0; while [ $n -lt 400 ] && read -r _ _ _ _ _ _ _ _ _ _ _ _ _ u s _ < /proc/$p/stat && [ $((u + s)) -lt $c ]; do sleep 0.1; n=$((n + 1)); done; rm busy' } },
} }
`,
    // Keys that fold a runtime probe: one every machine answers alike, one
    // naming a path under the checkout root, and one the worker's worktree
    // answers otherwise.
    'r/vx.config.mjs': `const log = ${JSON.stringify(path.join(root, 'probed.log'))}
const t = (probe) => ({
  exec: { command: 'echo "$PWD" >> ' + log },
  inputs: { files: ['vx.config.mjs'], runtime: [probe] },
  outputs: { files: [] },
  cache: true,
})
export default { name: 'r', tasks: { same: t('echo 1.4.2'), root: t('pwd'), here: t('git rev-parse --git-dir'),
  // A tool the repository builds.
  built: { ...t('cat ../a/out/a.txt'), dependsOn: ['a#gen'] } } }
`,
    // Tasks core pins to the machine that runs \`vx run\`, each saying where it ran.
    'p/vx.config.mjs': `const log = ${JSON.stringify(path.join(root, 'pinned.log'))}
const at = (name) => 'echo "' + name + ' $PWD" >> ' + log
export default { name: 'p', tasks: {
  here: { exec: { command: at('here'), remote: false } },
  above: { dependsOn: ['here'], exec: { command: at('above') } },
  tty: { exec: { command: at('tty'), interactive: true } },
  srv: { exec: { command: at('srv') + ' && touch up && echo up && exec sleep 60', remote: false, persistent: { readyWhen: 'up' } } },
  near: { dependsOn: ['srv'], exec: { command: at('near') } },
} }
`,
    // A committed file under a task's output glob: never its output.
    'g/gen/keep.txt': 'tracked\n',
    'g/vx.config.mjs': `export default { name: 'g', tasks: {
  gen: { exec: { command: 'echo made > gen/out.txt' }, inputs: { files: ['vx.config.mjs'] }, outputs: { files: ['gen/**'] }, cache: true },
  use: { dependsOn: ['gen'], exec: { command: 'cat gen/keep.txt gen/out.txt' } },
} }
`,
    // A literal output the command never writes: required where it ran too.
    'o/vx.config.mjs': `export default { name: 'o', tasks: {
  lit: { exec: { command: 'mkdir -p out' }, inputs: { files: ['vx.config.mjs'] }, outputs: { files: ['out/x.js'] }, cache: true },
  use: { dependsOn: ['lit'], exec: { command: 'echo use-ran' } },
} }
`,
    // A task that rewrites its own input, as a formatter does.
    'f/in.txt': '1\n',
    'f/vx.config.mjs': `export default { name: 'f', tasks: {
  fmt: { exec: { command: 'echo x >> in.txt && mkdir -p out && cp in.txt out/f.txt' }, inputs: { files: ['in.txt'] }, outputs: { files: ['out/**'] }, cache: true },
} }
`,
    // A task keying a file a git filter may check out otherwise.
    'e/src/t.txt': 'a\nb\n',
    'e/vx.config.mjs': `export default { name: 'e', tasks: {
  copy: { exec: { command: 'mkdir -p out && cp src/t.txt out/t.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true },
} }
`,
    // Two uncached generators, long enough to run on two workers, and a
    // task reading both: no cache carries their files (#4407).
    'k/vx.config.mjs': `const gen = (n) => ({ exec: { command: 'sleep 1 && echo ' + n + ' > ' + n + '.txt' } })
export default { name: 'k', tasks: {
  one: gen('one'), two: gen('two'),
  both: { dependsOn: ['one', 'two'], exec: { command: 'cat one.txt two.txt' } },
} }
`,
    // Tasks big enough that their peak memory is measured, one after another.
    'm/vx.config.mjs': `const t = (dependsOn) => ({ dependsOn, exec: { command: ${JSON.stringify(
      `${process.execPath} -e "const b = Buffer.alloc(64 * 2 ** 20, 1); await Bun.sleep(300); console.log(b[0])"`,
    )} } })
export default { name: 'm', tasks: { m1: t([]), m2: t([]), m3: t(['m1', 'm2']) } }
`,
    // Wide, then a two-task lull, then wide again.
    'c/vx.config.mjs': `const t = (dependsOn) => ({ exec: { command: 'sleep 0.3' }, dependsOn })
export default { name: 'c', tasks: {
  x1: t([]), x2: t([]), y1: t(['x1', 'x2']), y2: t(['y1']), z1: t(['y2']), z2: t(['y2']),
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
}

export async function teardown(): Promise<void> {
  // A worker still ending writes under it while it goes, and the removal
  // reports success with the tree still there: one root left per test.
  for (let i = 0; i < 100 && existsSync(root); i++) {
    await rm(root, { recursive: true, force: true }).catch(() => {})
    for (const n of ['', '2'])
      await rm(`${root}-worker${n}`, { recursive: true, force: true }).catch(() => {})
    if (existsSync(root)) await Bun.sleep(50)
  }
}

/**
 * A checkout of `at`'s commit for a worker started by hand, as another CI job
 * has: its directory, and the variable that shares the run's store with it.
 */
export function workerCheckout(at: string, n = ''): { cwd: string; env: Record<string, string> } {
  const cwd = `${at}-worker${n}`
  Bun.spawnSync(['git', 'worktree', 'add', '-q', '--detach', cwd], { cwd: at })
  return { cwd, env: { VX_CACHE_DIR: path.join(at, '.vx/cache') } }
}

/** `vx`, a distributed run when `run` names one; its id is a fresh UUID. */
export function vx(args: string[], run?: string, extra: Record<string, string> = {}) {
  const { VX_DTE_RUN: _, ...env } = process.env
  return Bun.spawnSync([process.execPath, CORE_BIN, ...args], {
    cwd: root,
    env: {
      ...env,
      ...(run === undefined ? {} : { VX_DTE_RUN: crypto.randomUUID() }),
      NO_COLOR: '1',
      ...extra,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
}

/**
 * A worker started as CI starts one, after its run's orchestrator: one
 * that finds no live run yet leaves at once, and is started again.
 */
export async function workerOf(
  start: () => Bun.Subprocess<'ignore', 'pipe', 'pipe'>,
  run: Bun.Subprocess,
): Promise<{ exited: number; out: string }> {
  let over = false
  void run.exited.then(() => (over = true))
  for (;;) {
    const w = start()
    const [out, exited] = await Promise.all([new Response(w.stdout).text(), w.exited])
    if (out !== '' || over) return { exited, out }
    await Bun.sleep(100)
  }
}

/**
 * The children of `pid` (those whose command line holds `match`, if given),
 * named as this process's pid namespace names them. A sandbox in an
 * unprivileged container cannot mount its own /proc (EPERM), so /proc and
 * `pgrep` there name an outer namespace's pids: `pgrep -P <our pid>` found no
 * worker and every pid it gave was another process (2026-11-23). Each
 * process's `NSpid` lists its pid at every level from /proc's down, and ours
 * is the level at which /proc names this process `process.pid`. macOS has no
 * /proc: `pgrep` there (its `ps` is setuid, which the sandbox will not spawn).
 */
export function children(pid: number, match?: string): number[] {
  if (process.platform !== 'linux') {
    const args = ['pgrep', '-P', String(pid), ...(match === undefined ? [] : ['-f', match])]
    return Bun.spawnSync(args).stdout.toString().split('\n').filter(Boolean).map(Number)
  }
  const nspid = (status: string): number[] =>
    (/^NSpid:\s*(.*)$/m.exec(status)?.[1] ?? '').split(/\s+/).filter(Boolean).map(Number)
  const level = nspid(readFileSync('/proc/self/status', 'utf8')).indexOf(process.pid)
  const rows: Array<{ dir: string; pid: number | undefined; ppid: number }> = []
  for (const dir of readdirSync('/proc')) {
    if (!/^\d+$/.test(dir)) continue
    try {
      const status = readFileSync(`/proc/${dir}/status`, 'utf8')
      const ppid = Number(/^PPid:\s*(\d+)/m.exec(status)?.[1])
      rows.push({ dir, pid: nspid(status)[level], ppid })
    } catch {
      // Gone since the listing.
    }
  }
  const ours = new Map(rows.map((r) => [Number(r.dir), r.pid]))
  return rows
    .filter((r) => r.pid !== undefined && ours.get(r.ppid) === pid)
    .filter((r) => {
      if (match === undefined) return true
      try {
        return readFileSync(`/proc/${r.dir}/cmdline`, 'utf8').replaceAll('\0', ' ').includes(match)
      } catch {
        return false
      }
    })
    .map((r) => r.pid!)
}

/**
 * Does /proc name this namespace's processes? Where it does not (`children`),
 * vx reads no process tree: a table of strangers is no answer.
 */
export function procfsOwn(): boolean {
  try {
    return readlinkSync('/proc/self') === String(process.pid)
  } catch {
    return false
  }
}

/** The pids under `pid`, at every depth (`children`). */
export function descendants(pid: number): number[] {
  const out: number[] = []
  for (let i = -1; i < out.length; i++) out.push(...children(i < 0 ? pid : out[i]!))
  return out
}

export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
