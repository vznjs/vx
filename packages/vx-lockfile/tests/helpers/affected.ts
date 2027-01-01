import path from 'node:path'

const CORE_BIN = path.resolve(import.meta.dir, '../../node_modules/.bin/vx')

/** The task ids whose key moved between two plans of the same tasks, sorted. */
export function moved(before: Record<string, string>, after: Record<string, string>): string[] {
  if (Object.keys(after).sort().join() !== Object.keys(before).sort().join()) {
    throw new Error('the two plans hold different tasks')
  }
  return Object.keys(after)
    .filter((id) => after[id] !== before[id])
    .sort()
}

/**
 * `vx lock`, then commit everything in the fixture, so `--affected=HEAD` diffs
 * the working tree against it: a workspace that uses vx commits its lock.
 */
export function commitAll(root: string): void {
  Bun.spawnSync({ cmd: [process.execPath, CORE_BIN, 'lock'], cwd: root })
  const git = (...args: string[]) =>
    Bun.spawnSync({
      cmd: [
        'git',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'user.email=t@vx',
        '-c',
        'user.name=t',
        ...args,
      ],
      cwd: root,
    })
  git('add', '.')
  git('commit', '-q', '-m', 'init')
}

/** `vx lock` in `root`, as a user runs it after an install: a run keys from what it records. */
export function lockAt(root: string): void {
  const lock = Bun.spawnSync({ cmd: [process.execPath, CORE_BIN, 'lock'], cwd: root })
  if (lock.exitCode !== 0) throw new Error(`vx lock: ${new TextDecoder().decode(lock.stderr)}`)
}

/** The same run, after `vx lock`, when it is refused: its exit code and stderr. */
export function affectedRefusal(
  root: string,
  task: string,
): { exitCode: number | null; stderr: string } {
  lockAt(root)
  const r = Bun.spawnSync({
    cmd: [process.execPath, CORE_BIN, 'run', task, '--affected=HEAD', '--dry', '--format', 'json'],
    cwd: root,
    env: { ...process.env, CI: '', GITHUB_ACTIONS: '', NO_COLOR: '1' },
  })
  return { exitCode: r.exitCode, stderr: new TextDecoder().decode(r.stderr) }
}

/**
 * `vx lock`, then `vx run <task> --affected=HEAD --dry --format json` through the
 * real CLI: the ids of the tasks the run selected, sorted. An empty
 * selection prints no plan, only its "nothing affected" line. `lock: false`
 * runs on the lock as it is.
 */
export function affectedIds(root: string, task: string, opts: { lock?: boolean } = {}): string[] {
  if (opts.lock !== false) lockAt(root)
  const r = Bun.spawnSync({
    cmd: [process.execPath, CORE_BIN, 'run', task, '--affected=HEAD', '--dry', '--format', 'json'],
    cwd: root,
    env: { ...process.env, CI: '', GITHUB_ACTIONS: '', NO_COLOR: '1' },
  })
  const stdout = new TextDecoder().decode(r.stdout)
  const all = stdout + new TextDecoder().decode(r.stderr)
  if (r.exitCode !== 0) throw new Error(`vx run --affected exited ${r.exitCode}:\n${all}`)
  if (all.includes('nothing affected')) return []
  const plan = JSON.parse(stdout) as { tasks: Array<{ id: string }> }
  return plan.tasks.map((t) => t.id).sort()
}
