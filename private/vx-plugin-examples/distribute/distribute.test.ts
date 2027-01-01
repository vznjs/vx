// The second Distributed task execution, held by vx's own run(): it uses
// only `@vzn/vx`, so the contract is wide enough for anyone to build one.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { run, type Logger } from '@vzn/vx'

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-distribute-'))
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'ws', private: true }))
  Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function pkg(name: string, config: string): Promise<string> {
  const dir = path.join(root, 'packages', name)
  await mkdir(dir, { recursive: true })
  await writeFile(
    path.join(dir, 'vx.config.mjs'),
    config.replace('export default {', `export default { name: ${JSON.stringify(name)},`),
  )
  return dir
}

/** `.vx/workspace.mjs` declaring `distribute(workers)`, then `vx lock`. */
async function workspace(workers: number): Promise<void> {
  const from = JSON.stringify(path.join(import.meta.dir, 'distribute.ts'))
  await Bun.write(
    path.join(root, '.vx/workspace.mjs'),
    `import { distribute } from ${from}\nexport default { plugins: [distribute(${workers})] }\n`,
  )
  const vx = path.join(path.dirname(new URL(import.meta.resolve('@vzn/vx')).pathname), 'bin.ts')
  const lock = Bun.spawnSync({ cmd: [process.execPath, vx, 'lock'], cwd: root })
  expect([lock.exitCode, lock.stderr.toString()]).toEqual([0, ''])
}

const quiet = (out: string[] = []): Logger => ({
  status() {},
  taskStart() {},
  taskStdout: (_n, chunk) => void out.push(chunk),
  taskStderr: (_n, chunk) => void out.push(chunk),
  taskComplete() {},
})

it('runs each task on a worker, streams its output, and caches it as the floor would', async () => {
  const dir = await pkg(
    'a',
    `export default { tasks: {
      one: { exec: { command: 'echo one > one.txt; echo said-one' }, inputs: { files: [] }, outputs: { files: ['one.txt'] }, cache: true },
      two: { exec: { command: 'echo two > two.txt; echo said-two >&2' }, inputs: { files: [] }, outputs: { files: ['two.txt'] }, cache: true },
    } }`,
  )
  await workspace(2)
  const out: string[] = []
  const first = await run({
    cwd: root,
    tasks: ['one', 'two'],
    log: quiet(out),
    handleSignals: false,
  })
  expect(
    first.outcomes
      .map((o) => [o.node.id, o.status, o.placement?.where?.startsWith('w#')])
      .sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
  ).toEqual([
    ['a#one', 'success', true],
    ['a#two', 'success', true],
  ])
  expect(out.sort((x, y) => x.localeCompare(y))).toEqual(['said-one\n', 'said-two\n'])
  expect(await Bun.file(path.join(dir, 'one.txt')).text()).toBe('one\n')
  await rm(path.join(dir, 'one.txt'))
  const again = await run({ cwd: root, tasks: ['one'], log: quiet(), handleSignals: false })
  expect(again.outcomes.map((o) => [o.node.id, o.status])).toEqual([['a#one', 'cache-hit']])
  expect(await Bun.file(path.join(dir, 'one.txt')).text()).toBe('one\n')
}, 30_000)

it('runs a task beside its dependencies, each built where it is needed', async () => {
  const dir = await pkg(
    'a',
    `export default { tasks: {
      lib: { exec: { command: 'mkdir -p lib; echo lib > lib/o' }, inputs: { files: [] }, outputs: { files: ['lib/**'] }, cache: true },
      env: { exec: { command: 'echo env > env.txt' }, outputs: { files: ['env.txt'] } },
      app: { exec: { command: 'cat lib/o env.txt > app.txt' }, dependsOn: ['lib', 'env'], inputs: { files: [] }, outputs: { files: ['app.txt'] }, cache: true },
      bad: { exec: { command: 'echo no >&2; exit 3' }, dependsOn: ['app'] },
    } }`,
  )
  await workspace(2)
  const out: string[] = []
  const r = await run({ cwd: root, tasks: ['bad'], log: quiet(out), handleSignals: false })
  expect(Object.fromEntries(r.outcomes.map((o) => [o.node.id, [o.status, o.exitCode]]))).toEqual({
    'a#lib': ['success', 0],
    'a#env': ['success', 0],
    'a#app': ['success', 0],
    'a#bad': ['failed', 3],
  })
  expect(out).toEqual(['no\n'])
  expect(await Bun.file(path.join(dir, 'app.txt')).text()).toBe('lib\nenv\n')
  expect(await Bun.file(path.join(dir, 'env.txt')).text()).toBe('env\n')
}, 30_000)

it('carries text across the ends of a pipe chunk, both ways', async () => {
  // Linux takes no environment entry past 128 KiB.
  const word = 'é'.repeat(50_001)
  await pkg(
    'a',
    `export default { tasks: { say: { exec: { command: 'printf %s "$WORD" "$WORD" "$WORD"', env: { define: { WORD: '${word}' } } } } } }`,
  )
  await workspace(1)
  const out: string[] = []
  const r = await run({ cwd: root, tasks: ['say'], log: quiet(out), handleSignals: false })
  expect(r.outcomes.map((o) => o.status)).toEqual(['success'])
  expect(out.join('') === word.repeat(3)).toBe(true)
}, 30_000)

it('gives a task back to this machine when its worker dies under it', async () => {
  // On the worker the command kills it; given back, it runs here, where the
  // marker it left outside both checkouts says not to. On Linux the shell's parent is vx-measure, a
  // SIGKILL it cannot pass on, so the worker is that helper's parent. Linux
  // walks /proc, not `ps`: a sandbox in an unprivileged container cannot
  // mount its own /proc, so /proc and `ps` name an outer namespace's pids
  // (2026-11-23), and the last NSpid entry is the pid `kill` takes here.
  const linux = [
    'read -r _ _ _ w _ < /proc/self/stat',
    'case "$(cat /proc/$w/comm)" in task-measure*) read -r _ _ _ w _ < /proc/$w/stat;; esac',
    'kill -9 $(sed -n "s/^NSpid:.*[[:space:]]//p" /proc/$w/status)',
  ].join('; ')
  const mac =
    'w=$PPID; case "$(ps -o comm= -p $w)" in task-measure*) w=$(ps -o ppid= -p $w);; esac; kill -9 $w'
  const kill = process.platform === 'linux' ? linux : mac
  const gone = `${root}-gone`
  const dir = await pkg(
    'a',
    `export default { tasks: { hi: { exec: { command: ${JSON.stringify(`if [ ! -e ${gone} ]; then touch ${gone}; ${kill}; sleep 5; fi; echo here > here.txt`)} } } } }`,
  )
  await workspace(1)
  const r = await run({ cwd: root, tasks: ['hi'], log: quiet(), handleSignals: false })
  expect(r.outcomes.map((o) => [o.node.id, o.status, o.placement?.where])).toEqual([
    ['a#hi', 'success', undefined],
  ])
  expect(await Bun.file(gone).exists()).toBe(true)
  await rm(gone)
  expect(await Bun.file(path.join(dir, 'here.txt')).text()).toBe('here\n')
}, 30_000)
