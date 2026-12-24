// A terminal nobody reads: a remote editor's closed tab, a stalled ssh link.
// It takes ~64 KiB, then held vx's one thread inside write(2): the run and the
// watch stood still, and a stop signal was never seen. Unsafe: a pty, which
// macOS's sandbox refuses.

import { readdirSync, readFileSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { isAlive, killIfAlive } from './helpers/alive.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')
const TASKS = 40

// The terminal's reader, a process of its own: SIGSTOP is a reader that stopped.
const READER = `
const [bin, ...args] = process.argv.slice(1)
let screen = ''
const text = new TextDecoder()
const vx = Bun.spawn([process.execPath, bin, ...args], {
  env: { ...process.env, CI: '', GITHUB_ACTIONS: '', NO_COLOR: '1' },
  terminal: { cols: 100, rows: 40, data: (_t, d) => { screen += text.decode(d, { stream: true }) } },
})
await Bun.write('vx.pid', String(vx.pid))
const code = await vx.exited
vx.terminal.close()
await Bun.write('screen.txt', screen)
process.exit(code)
`

let root: string
let reader: Bun.Subprocess | undefined
let pid: number | undefined
beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-unread-terminal-' })
  await writeFile(path.join(root, '.gitignore'), 'vx.pid\nscreen.txt\ndone\nout\n')
})
afterEach(async () => {
  if (pid !== undefined) killIfAlive(pid)
  reader?.kill('SIGKILL')
  await rm(root, { recursive: true, force: true })
})

async function until(what: () => boolean, ms: number): Promise<boolean> {
  const end = performance.now() + ms
  while (!what()) {
    if (performance.now() > end) return false
    await Bun.sleep(50)
  }
  return true
}
const read = (file: string): string => {
  try {
    return readFileSync(path.join(root, file), 'utf8')
  } catch {
    return ''
  }
}

/** vx on a terminal; its reader stops once `ready`. */
async function unread(args: string[], ready: () => boolean): Promise<Bun.Subprocess> {
  reader = Bun.spawn([process.execPath, '-e', READER, BIN, ...args], { cwd: root })
  expect(await until(() => read('vx.pid') !== '' && ready(), 20_000)).toBe(true)
  pid = Number(read('vx.pid'))
  reader.kill('SIGSTOP')
  return reader
}

const done = (): number => {
  try {
    return readdirSync(path.join(root, 'done')).length
  } catch {
    return 0
  }
}

it('a run builds everything unread, and a reader that comes back gets every line', async () => {
  const tasks = Array.from(
    { length: TASKS },
    (_, i) =>
      `t${i}: { exec: { command: 'sleep 0.1; for n in $(seq 80); do echo "task ${i} compiled a source file, line $n of it"; done; mkdir -p ../../done && touch ../../done/${i}' } }`,
  )
  await addProject(root, 'app', {
    config: `export default { tasks: { ${tasks.join(',\n')}, all: { dependsOn: [${Array.from({ length: TASKS }, (_, i) => `'t${i}'`).join(',')}] } } }`,
  })
  const back = await unread(
    ['run', 'app#all', '--output-logs=full', '--concurrency=2'],
    () => done() > 0,
  )
  expect(await until(() => done() === TASKS, 25_000)).toBe(true)
  back.kill('SIGCONT')
  expect(await back.exited).toBe(0)
  const screen = read('screen.txt')
  const missing: string[] = []
  for (let i = 0; i < TASKS; i++)
    for (let n = 1; n <= 80; n++)
      if (!screen.includes(`task ${i} compiled a source file, line ${n} of it`))
        missing.push(`${i}:${n}`)
  expect(missing).toEqual([])
  // The summary, after the last line.
  expect(screen.slice(-3_000).includes(`${TASKS} success`)).toBe(true)
}, 60_000)

// Each write the terminal refused was tried again 50 ms later, whatever the
// reader had taken since: under 1 MB a second.
it('a terminal that is read takes a long log as fast as it reads', async () => {
  await addProject(root, 'app', {
    config: `export default { tasks: { build: { exec: { command: 'cat log' } } } }`,
    files: { log: 'compiled a source file of the app\n'.repeat(600_000) },
  })
  const started = performance.now()
  reader = Bun.spawn([process.execPath, '-e', READER, BIN, 'run', 'app#build'], { cwd: root })
  expect(await reader.exited).toBe(0)
  expect(read('screen.txt').split('compiled a source file').length).toBe(600_001)
  // 20 MB: some 12 to 18 s before, 2 s since.
  expect(performance.now() - started).toBeLessThan(7_000)
}, 60_000)

it('a watch builds every save unread, and a stop signal ends it', async () => {
  await addProject(root, 'app', {
    files: { 'src.txt': '0' },
    config: `export default { tasks: { build: {
      exec: { command: 'for n in $(seq 1500); do echo "compiled a source file of the app, line $n of it"; done; cat src.txt > ../../out' },
      inputs: { files: ['src.txt'] },
    } } }`,
  })
  const src = path.join(root, 'packages', 'app', 'src.txt')
  await unread(['watch', 'app#build', '--output-logs=full'], () => read('out') === '0')
  for (const save of ['1', '2', '3']) {
    await Bun.sleep(300)
    await writeFile(src, save)
    expect(await until(() => read('out') === save, 15_000)).toBe(true)
  }
  await Bun.sleep(1_000)
  process.kill(pid!, 'SIGTERM')
  expect(await until(() => !isAlive(pid!), 5_000)).toBe(true)
}, 60_000)
