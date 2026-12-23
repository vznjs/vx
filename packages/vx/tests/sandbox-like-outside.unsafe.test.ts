// Linux: programs that behaved differently in the sandbox than outside it,
// under a green task, or failed only there (second bug hunt, 2026-12-23).
import { chmodSync, lstatSync, mkdirSync, readlinkSync, symlinkSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { type Box, makeBox } from './helpers/box.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'

const available = await sandboxAvailable('sandbox like-outside tests')

describe.skipIf(!available || process.platform !== 'linux')('in the sandbox, as outside', () => {
  const made: Box[] = []
  const box = async (...a: Parameters<typeof makeBox>): Promise<Box> => {
    const b = await makeBox(...a)
    made.push(b)
    return b
  }
  afterEach(async () => {
    for (const b of made.splice(0)) await rm(b.root, { recursive: true, force: true })
  })
  const saved = { cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } }

  // vx's own observer stayed in the command's group for as long as the
  // helper lived, and read as the task's own leftover: never saved.
  it('a detached helper leaves the task saved', async () => {
    const b = await box({ 'src/a': 'a' })
    const t = () =>
      b.task(
        'mkdir -p dist; cp src/a dist/a; setsid sleep 2 </dev/null >/dev/null 2>&1 &',
        { read: ['src/'], write: ['dist/'] },
        { task: saved },
      )
    expect([(await t()).status, (await t()).status]).toEqual(['success', 'cache-hit'])
  })

  it('CONTROL: a program still in its group is a leftover, and nothing is saved', async () => {
    const b = await box({ 'src/a': 'a' })
    const t = () =>
      b.task(
        'mkdir -p dist; cp src/a dist/a; sleep 2 </dev/null >/dev/null 2>&1 &',
        { read: ['src/'], write: ['dist/'] },
        { task: saved },
      )
    expect([(await t()).status, (await t()).status]).toEqual(['success', 'success'])
  })

  // `php -S`: no Content-Length, the closed connection ends the answer.
  it('a server on this machine ends its answer by closing', async () => {
    const server = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        data(s) {
          s.write('HTTP/1.0 200 OK\r\n\r\nall of it\n')
          s.end()
        },
      },
    })
    try {
      const b = await box()
      const r = await b.task(`curl -sS -m 5 http://127.0.0.1:${server.port}/`, {
        network: [`127.0.0.1:${server.port}`],
      })
      expect([r.status, r.out]).toEqual(['success', 'all of it\n'])
    } finally {
      server.stop(true)
    }
  })

  // Java's HttpClient and rsync send no login to a proxy: a 407 for a host
  // the task was granted. The socket is the task's alone.
  it('a client that logs in to no proxy reaches a granted host', async () => {
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Response('here\n'),
    })
    try {
      const b = await box()
      const at = `127.0.0.1:${server.port}`
      const r = await b.task(
        `curl -sS -m 5 --noproxy '' -x "http://\${HTTPS_PROXY#*@}" http://${at}/`,
        { network: [at] },
      )
      expect([r.status, r.out]).toEqual(['success', 'here\n'])
    } finally {
      await server.stop(true)
    }
  })

  // The observer answered an interrupted look with "not there".
  it('files are there for a script that gets signals', async () => {
    const b = await box({
      ...Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`src/${i}.md`, ''])),
      'pages.py': `import signal, os
signal.signal(signal.SIGALRM, lambda *a: None); signal.setitimer(signal.ITIMER_REAL, .001, .001)
n = sum(os.path.exists(f'src/{i}.md') for r in range(80) for i in range(100))
signal.setitimer(signal.ITIMER_REAL, 0)
print(n)
`,
    })
    const r = await b.task('python3 pages.py', { read: ['src/', 'pages.py'] })
    expect([r.status, r.out]).toEqual(['success', '8000\n'])
  })

  // The observer became the tracer of a program with a SIGCHLD handler, and
  // Linux allows one: its own child's stop never came, for ever.
  it('a program with a SIGCHLD handler traces its own child', async () => {
    const b = await box({
      'trace.py': `import ctypes, os, signal
signal.signal(signal.SIGCHLD, lambda *a: None)
libc = ctypes.CDLL(None, use_errno=True); pid = os.fork()
if pid == 0:
    libc.ptrace(0, 0, 0, 0); os.kill(os.getpid(), signal.SIGSTOP); os._exit(5)
_, st = os.waitpid(pid, 0); libc.ptrace(7, pid, 0, 0); _, st = os.waitpid(pid, 0)
print('ended with', os.waitstatus_to_exitcode(st))
`,
    })
    const r = await b.task('timeout 8 python3 trace.py', { read: ['trace.py'] })
    expect([r.status, r.out]).toEqual(['success', 'ended with 5\n'])
  })

  // A tracer that asked for a process as it forked waited for ever.
  it('a debugger attaches to a program at work that has a handler', async () => {
    const b = await box({
      'attach.py': `import ctypes, os, signal, time
libc = ctypes.CDLL(None, use_errno=True)
for i in range(60):
    pid = os.fork()
    if pid == 0:
        signal.signal(signal.SIGCHLD, lambda *a: None)
        while True:
            c = os.fork()
            if c == 0: os._exit(0)
            os.waitpid(c, 0)
    time.sleep(0.002 + i % 7 / 2000)
    if libc.ptrace(16, pid, 0, 0) != 0: raise OSError(ctypes.get_errno())
    os.waitpid(pid, 0); os.kill(pid, 9); os.waitpid(pid, 0)
print('attached')
`,
    })
    const r = await b.task('timeout -s KILL 15 python3 attach.py', { read: ['attach.py'] })
    expect([r.status, r.out]).toEqual(['success', 'attached\n'])
  }, 30_000)

  // A dial to a free port may be given that very port, and meets itself:
  // a task was told a server is up that nobody had started.
  it('a port that only the asking itself answers on is down', () => {
    const ask = `import { portsDown } from '@vzn/vx-sandbox/testing'
      const said = []
      for (let i = 0; i < 20; i++) said.push(...(await portsDown([40000], new Set())))
      console.log(said.length)`
    const range = 'echo "40000 40001" > /proc/sys/net/ipv4/ip_local_port_range'
    const own = '--dev-bind / / --unshare-user --unshare-net --uid 0 --gid 0 --cap-add ALL'
    const r = Bun.spawnSync(
      ['bwrap', ...own.split(' '), 'sh', '-c', `${range} && "$0" -e "$1"`, process.execPath, ask],
      { cwd: import.meta.dir },
    )
    expect([r.stdout.toString(), r.stderr.toString()]).toEqual(['20\n', ''])
  })

  // A link a pattern matched was bound as a file of its own: a bundler and
  // Node loaded one module twice, and a copy held two files.
  it('a link a pattern grants is that link', async () => {
    const b = await box({ 'src/store.js': 'x\n' })
    symlinkSync('store.js', path.join(b.dir, 'src/alias.js'))
    const r = await b.task('readlink src/alias.js; cat src/alias.js; cp -R src dist/src', {
      read: ['src/*.js'],
      write: ['dist/'],
    })
    expect([r.status, r.out, readlinkSync(path.join(b.dir, 'dist/src/alias.js'))]).toEqual([
      'success',
      'store.js\nx\n',
      'store.js',
    ])
  })

  // Beside a write grant a link out of the project was left out, silently.
  it('a link to a place not granted is listed and copied, beside a write grant', async () => {
    const b = await box({ 'src/a': 'a' }, { q: { files: { 's.txt': 's\n' } } })
    symlinkSync('../../q/s.txt', path.join(b.dir, 'src/s.txt'))
    const r = await b.task('cp -RP src out/src; ls src', {
      read: ['.'],
      write: ['out/', 'src/gen/'],
    })
    expect([r.status, r.out]).toEqual(['success', 'a\ngen\ns.txt\n'])
    expect(lstatSync(path.join(b.dir, 'out/src/s.txt')).isSymbolicLink()).toBe(true)
    // What it leads to stays hidden.
    const read = await b.task('cat src/s.txt', { read: ['.'], write: ['out/', 'src/gen/'] })
    expect(read.status).toBe('failed')
  })

  // bwrap makes a folder that holds only laid links itself, as 0700.
  it('a folder with nothing but links has its own mode', async () => {
    const b = await box({ 'lib/cli.js': 'c\n' })
    mkdirSync(path.join(b.dir, 'bin'))
    symlinkSync('../lib/cli.js', path.join(b.dir, 'bin/cli.js'))
    chmodSync(path.join(b.dir, 'bin'), 0o755)
    const r = await b.task('stat -c %a bin', { read: ['bin/cli.js', 'lib/*.js'] })
    expect([r.status, r.out]).toEqual(['success', '755\n'])
  })

  // `dist` claims the folder itself, more than `dist/**`.
  it.each(['dist', 'dist/', 'dist/**'])(
    'an output `%s` may be removed and made again',
    async (o) => {
      const b = await box({ 'dist/old': 'o' })
      const r = await b.task(
        'rm -rf dist && mkdir dist && echo n > dist/new',
        { write: ['dist/'] },
        { task: { outputs: { files: [o] } } },
      )
      expect([r.status, r.lines, b.read('dist/new'), b.read('dist/old')]).toEqual([
        'success',
        [],
        'n\n',
        undefined,
      ])
    },
  )

  // `dist -> build`, and a grant below the link: bubblewrap refused to lay
  // the link over the folder the mount below had made.
  it('a write grant below a linked folder is writable', async () => {
    const b = await box({ 'build/client/old': 'o' })
    symlinkSync('build', path.join(b.dir, 'dist'))
    const r = await b.task('echo n > dist/client/new', {
      read: ['.'],
      write: ['dist/client/'],
    })
    expect([r.status, r.lines, b.read('build/client/new')]).toEqual(['success', [], 'n\n'])
  })

  // Linux gives a socket's whole path 107 characters.
  it('leaves room for a long socket name in the temp folder', async () => {
    const b = await box()
    const r = await b.task('printf %s "$TMPDIR" | wc -c', {})
    expect(Number(r.out)).toBeLessThan(30)
  })

  // The task's proxy variables come last, but for the ones it sets itself:
  // a test that mocks HTTPS needs the client to leave the proxy alone.
  it('a proxy variable the task defines wins, and opens nothing', async () => {
    const b = await box()
    const r = await b.task(
      'echo "$HTTPS_PROXY|$NO_PROXY|$(curl -sS -m 5 https://example.com 2>&1 | head -c 4)"; true',
      {},
      { env: { define: { HTTPS_PROXY: '', NO_PROXY: '*' } } },
    )
    expect(r.out).toBe('|*|curl\n')
  })

  // The sandbox hands Java an agent, which a runtime made by jlink lacks the
  // module for: it could not start. Defined empty, there is none.
  it('a task that defines JAVA_TOOL_OPTIONS empty has no Java agent', async () => {
    const b = await box()
    const command = 'case "${JAVA_TOOL_OPTIONS-}" in *agent*) echo agent;; *) echo none;; esac'
    const allow = { network: ['example.com'] }
    const plain = await b.task(command, allow)
    const off = await b.task(command, allow, { env: { define: { JAVA_TOOL_OPTIONS: '' } } })
    expect([plain.out, off.out]).toEqual(['agent\n', 'none\n'])
  })

  it('CONTROL: one it does not define is the sandbox’s', async () => {
    const b = await box()
    const r = await b.task(
      'echo "$NO_PROXY"; test -n "$HTTPS_PROXY"',
      {},
      {
        env: { define: { OTHER: 'x' } },
      },
    )
    expect([r.status, r.out.includes('*')]).toEqual(['success', false])
  })

  // An app in Docker Compose asks `api:3000`; `vx lock` refused the name.
  it('a host of one word can be granted', async () => {
    const b = await box()
    const r = await b.task('true', { network: ['nexus', 'api:3000'] })
    expect([r.status, r.out]).toEqual(['success', ''])
  })
})
