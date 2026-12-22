// The observer's binaries are committed (`scripts/build-observe.ts`), so a
// change to its source that was never built would ship the old program.
// And the program itself, with no sandbox around it: what it prints is
// what `violations.ts` parses.

import { createHash } from 'node:crypto'
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { deniedCalls, observedWrites } from '@vzn/vx-sandbox/testing'
import { envFlag } from './helpers/env.js'
import { SANDBOX_SRC } from './helpers/core-index.js'

const dir = path.join(SANDBOX_SRC, 'observe')
const arch = process.arch === 'x64' || process.arch === 'arm64' ? process.arch : undefined
const helper = path.join(dir, `vx-observe-${arch}`)

it('the committed binaries were built from the committed source', async () => {
  const source = await readFile(path.join(dir, 'vx-observe.c'))
  expect((await readFile(path.join(dir, 'source.sha256'), 'utf8')).trim()).toBe(
    createHash('sha256').update(source).digest('hex'),
  )
})

// Unsafe: under a sandboxed shard this test's own observer is the second
// listener of its filter chain, which the kernel refuses. Whether this
// kernel lets it listen at all; where CI requires the sandbox, it must.
const probe =
  process.platform === 'linux' && arch !== undefined
    ? Bun.spawnSync([helper, '1', '0', '/bin/sh', '-c', ':'], { stderr: 'pipe' })
    : undefined
const runs = probe?.exitCode === 0
if (probe !== undefined && !runs && envFlag('VX_REQUIRE_SANDBOX'))
  throw new Error(`vx-observe cannot run here: ${probe.stderr.toString().trim()}`)

describe.skipIf(!runs)('vx-observe', () => {
  const observe = async (reads: boolean, script: string) => {
    const tmp = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-observe-helper-')))
    await writeFile(path.join(tmp, 'here.txt'), 'here\n')
    const log = path.join(tmp, 'log')
    const p = Bun.spawn(
      ['/bin/sh', '-c', `exec "$0" 5 ${reads ? 1 : 0} /bin/sh -c "$1" 5>"$2"`, helper, script, log],
      { cwd: tmp, stdout: 'pipe', stderr: 'pipe' },
    )
    const [stdout, exitCode] = await Promise.all([new Response(p.stdout).text(), p.exited])
    const raw = await readFile(log, 'utf8')
    const lines = raw
      .split('\n')
      .filter((l) => l.includes(tmp))
      .map((l) => l.replace(/^\d+ /, '').replaceAll(tmp, '<tmp>'))
    await rm(tmp, { recursive: true, force: true })
    return { stdout, exitCode, lines, raw, tmp }
  }

  it('prints a failed read as strace -y does, the path as spelled, and no read that worked', async () => {
    const r = await observe(false, 'cat here.txt; { read x < ./gone.txt; } 2>/dev/null; exit 3')
    expect({ stdout: r.stdout, exitCode: r.exitCode, lines: r.lines }).toEqual({
      stdout: 'here\n',
      exitCode: 3,
      lines: ['openat(AT_FDCWD<<tmp>>, "./gone.txt", O_RDONLY) = -1 ENOENT (x)'],
    })
  })

  // x86_64's readlink() takes no directory; aarch64 has only readlinkat.
  it('names a relative path’s directory, by a chdir line where the call takes none', async () => {
    const r = await observe(false, 'readlink gone 2>/dev/null; exit 0')
    const calls = deniedCalls(r.raw, '/elsewhere').filter((c) => !c.rawPath.startsWith('/'))
    expect(calls.map((c) => [c.rawPath, c.dir, c.errno])).toEqual([['gone', r.tmp, 'ENOENT']])
  })

  // Its lines were dropped without a word on a full disk: a read the task
  // made under a widened grant went unjudged, and the run could cache it.
  it('fails, naming the disk, when its report cannot be written', async () => {
    const p = Bun.spawn(
      ['/bin/sh', '-c', `exec "$0" 5 1 /bin/sh -c 'cat /etc/hostname; exit 0' 5>/dev/full`, helper],
      {
        stdout: 'ignore',
        stderr: 'pipe',
      },
    )
    const [stderr, exitCode] = await Promise.all([new Response(p.stderr).text(), p.exited])
    expect({ stderr, exitCode }).toEqual({
      stderr: 'vx-observe: the report could not be written: no space left on device\n',
      exitCode: 125,
    })
  })

  it('asked for reads, prints the ones that worked too', async () => {
    const r = await observe(true, 'cat here.txt >/dev/null')
    expect(r.lines).toEqual(['openat(AT_FDCWD, "<tmp>/here.txt", O_RDONLY) = 3'])
  })

  // No shell tool calls openat2, so Python makes the raw call. Judged by
  // the call alone (its flags lie in a struct), a read that worked went
  // unreported and a refused one was named a write.
  it('judges an openat2 by its flags: a read is a read, a write a write', async () => {
    const openat2 = (file: string, flags: string) =>
      `python3 -I -c 'import ctypes,os;h=(ctypes.c_uint64*3)(${flags},0o644,0);` +
      `ctypes.CDLL(None).syscall(437,-100,b"${file}",h,24)'`
    const r = await observe(
      true,
      [
        openat2('here.txt', 'os.O_RDONLY'),
        openat2('gone.txt', 'os.O_RDONLY'),
        openat2('new.txt', 'os.O_WRONLY|os.O_CREAT'),
      ].join('; '),
    )
    expect(r.lines).toEqual([
      'openat(AT_FDCWD, "<tmp>/here.txt", O_RDONLY) = 3',
      'openat(AT_FDCWD<<tmp>>, "gone.txt", O_RDONLY) = -1 ENOENT (x)',
      'W openat "<tmp>/new.txt"',
    ])
  })

  // arm64 has a `truncate` of its own, which the first table left out.
  it('prints a truncate by path', async () => {
    const r = await observe(false, `python3 -I -c 'import os;os.truncate("here.txt",0)'`)
    expect(r.lines).toEqual(['W truncate "<tmp>/here.txt"'])
  })

  // A suite's repeated misses were a trace of 259 MB, which vx read whole.
  it('prints a call that says the same again once, and a file made again twice', async () => {
    const r = await observe(
      false,
      'for i in 1 2 3; do [ -e gone.txt ]; done; for i in 1 2; do : >a; : >a; rm a; done',
    )
    expect(r.lines.filter((l) => l.includes('gone.txt'))).toHaveLength(1)
    expect(r.lines.filter((l) => l.startsWith('W open'))).toHaveLength(2)
  })

  // The link is gone by the time vx looks (2026-12-22).
  it('says where a link led, for a write and a refused read', async () => {
    const r = await observe(
      false,
      'mkdir -p d/e; ln -s d/e l; echo x >l/new; { read x <l/gone; } 2>/dev/null; rm l',
    )
    expect(r.lines.filter((l) => l.startsWith('R'))).toEqual([
      'R "<tmp>/l/new" "<tmp>/d/e/new"',
      'R "<tmp>/l/gone" "<tmp>/d/e/gone"',
    ])
  })

  // The caller waits for the observer where no file call waits, and a
  // SIGCHLD there ended the call with EINTR: dash's `[ -f x ]` said no for
  // a file that is there, and the green task was saved (2026-12-22).
  it('a background job that ends breaks off no file call', async () => {
    const r = await observe(
      false,
      'n=0; for r in $(seq 40); do for j in 1 2 3 4 5 6; do /bin/true & done; ' +
        'for i in $(seq 60); do [ -f here.txt ] || n=$((n+1)); done; wait; done; echo $n',
    )
    expect(r.stdout).toBe('0\n')
  })

  // Its handler has no SA_RESTART on purpose, and adding it hung Python.
  it('a signal that lands as it starts reaches the command', async () => {
    let lost = 0
    // Each lands somewhere in the ~2 ms from the exec to the command's own.
    for (let i = 0; i < 400; i++) {
      const p = Bun.spawn([helper, '-1', '0', '/bin/sleep', '0.2'], {
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore'],
      })
      await Bun.sleep(0)
      const until = performance.now() + (i % 40) * 0.05
      while (performance.now() < until);
      process.kill(-p.pid, 'SIGTERM')
      await p.exited
      if (p.signalCode !== 'SIGTERM') lost++
    }
    expect(lost).toBe(0)
  })

  // As an ordinary user, whose ids it moves on with threads: one yet to end
  // took the signal, and the command read as killed, about 1 run in 100.
  it('a command that signals its own group ends with its own status', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'vx-observe-'))
    try {
      await chmod(tmp, 0o755)
      const own = path.join(tmp, 'observe')
      await copyFile(helper, own)
      await chmod(own, 0o755)
      const one = `setsid -w ${own} -1 0s /bin/sh -c "trap '' TERM; kill 0; exit 0" || echo "ended $?"`
      const many = ['xargs', '-P40', '-I{}', '/bin/sh', '-c', one]
      const user =
        process.getuid?.() === 0
          ? ['setpriv', '--reuid=65534', '--regid=65534', '--clear-groups']
          : []
      const p = Bun.spawnSync([...user, ...many], {
        cwd: tmp,
        stdin: Buffer.from('x\n'.repeat(1500)),
      })
      expect(p.stdout.toString() + p.stderr.toString()).toBe('')
      expect(p.exitCode).toBe(0)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  }, 60_000)

  it('a signal still ends the call a program waits in', async () => {
    const r = await observe(
      false,
      "timeout 5 python3 -I -c '\nimport os, signal, subprocess\nclass Done(Exception): pass\n" +
        'def h(*_): raise Done\nsignal.signal(signal.SIGCHLD, h)\nr, w = os.pipe()\n' +
        'os.mkfifo("ff")\nfor wait in (lambda: os.read(r, 1), lambda: open("ff")):\n' +
        '  subprocess.Popen(["sleep", "0.1"])\n  try: wait()\n  except Done: print("told")\n\'',
    )
    expect(r.stdout).toBe('told\ntold\n')
  })

  it('prints each write-intent call, a move as its source then its destination', async () => {
    const r = await observe(false, 'echo x > "a b.txt" && mv "a b.txt" c.txt && rm c.txt')
    expect(observedWrites(r.lines.join('\n')).map((l) => l.replace(/^deny \S+ /, ''))).toEqual([
      '<tmp>/a b.txt',
      '<tmp>/a b.txt',
      '<tmp>/c.txt',
      '<tmp>/c.txt',
    ])
  })

  it('leaves out a write under a path the runtime lets every task write, but not one in the project', () => {
    const trace = [
      'W openat "/tmp/claude/t/a.txt"',
      'W unlinkat "/tmp/claude/t/../t/a.txt"',
      'W openat "/tmp/claude/ws/proj/.git/hooks/x"',
      'W openat "/tmp/claudette/b.txt"',
      'W mkdirat "/home/u/out"',
    ].join('\n')
    expect(
      observedWrites(trace, { writable: ['/tmp/claude'], within: '/tmp/claude/ws/proj' }),
    ).toEqual([
      'deny openat /tmp/claude/ws/proj/.git/hooks/x',
      'deny openat /tmp/claudette/b.txt',
      'deny mkdirat /home/u/out',
    ])
    expect(observedWrites(trace)).toHaveLength(5)
  })
})
