// A dev server writes git-ignored files of its project as it boots
// (generated types, a log). Beside a task with a command and no inputs
// (an e2e run), such a path is watched, and each boot's writes were taken
// for edits: every `vx watch` began with a cycle that restarted the server,
// and a server writing two files apart was stopped mid-boot by one, then
// the next boot by the other, forever.

import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { ChangeJudge } from '../src/cli/watch-judge.js'
import { commandWindows } from '../src/orchestrator/index.js'
import { startWatch, until, type Watch } from './helpers/watch-loop.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const made: string[] = []
let watch: Watch | undefined
afterEach(async () => {
  watch?.proc.kill('SIGTERM')
  await watch?.proc.exited
  watch = undefined
  await Promise.all(made.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

/** `app`: a server that holds until `go`, logs its start and writes types before ready, and an e2e with no inputs. */
async function fixture(): Promise<{ root: string; app: string; other: string; go: string }> {
  const root = await makeWorkspace({ prefix: 'vx-watch-server-boot-' })
  const outside = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-server-boot-out-'))
  made.push(root, outside)
  const go = path.join(outside, 'go')
  const app = await addProject(
    root,
    'app',
    `export default { tasks: {
      dev: {
        exec: { command: 'while [ ! -f ${go} ]; do sleep 0.02; done; echo s >> starts.txt; sleep 1; mkdir -p .gen; echo $$ > .gen/types.txt; echo up; exec sleep 600', persistent: { readyWhen: 'up' } },
      },
      e2e: { exec: { command: 'echo e2e' }, dependsOn: ['dev'] },
    } }`,
  )
  await writeFile(path.join(app, '.gitignore'), '.gen/\nstarts.txt\n')
  const other = await addProject(
    root,
    'other',
    `export default { tasks: {
      e2e: { exec: { command: 'cat src/a.txt > out.txt' }, inputs: { files: ['src/**'] }, outputs: { files: ['out.txt'] }, cache: true },
    } }`,
  )
  await mkdir(path.join(other, 'src'), { recursive: true })
  await writeFile(path.join(other, 'src', 'a.txt'), 'o1\n')
  return { root, app, other, go }
}

const starts = async (app: string): Promise<number> =>
  ((await readFile(path.join(app, 'starts.txt'), 'utf8').catch(() => '')).match(/s/g) ?? []).length

it('a server booting behind the arm, writing ignored files, is stopped once at most', async () => {
  const { root, app, go } = await fixture()
  watch = startWatch(root, ['--all'], {}, 'e2e')
  const w = watch
  await until(() => w.out().includes('watching'), 'the watching marker')
  await writeFile(go, '')
  await until(() => w.out().includes('app#e2e'), 'app#e2e to run')
  // Its first write may stop the boot it was written in (an edit then is
  // one, cli.md "A server not ready yet"); the run after it is the last.
  await Bun.sleep(3_000)
  const settled = await starts(app)
  await Bun.sleep(2_000)
  expect(await starts(app), w.out()).toBe(settled)
  expect(settled, w.out()).toBeLessThanOrEqual(2)
  expect(w.cycles()).toBeLessThanOrEqual(1)
}, 40_000)

it('a server restarted by a cycle settles, its boot writes no edit of the next', async () => {
  const { root, app, other, go } = await fixture()
  await writeFile(go, '')
  watch = startWatch(root, ['--all'], {}, 'e2e')
  const w = watch
  await until(() => w.out().includes('watching'), 'the watching marker')
  await until(async () => (await starts(app)) >= 1, 'the server up')
  await writeFile(path.join(other, 'src', 'a.txt'), 'o2\n')
  await until(
    async () => (await readFile(path.join(other, 'out.txt'), 'utf8').catch(() => '')) === 'o2\n',
    'the edit built',
  )
  // The server has no inputs, so the cycle restarts it; a boot stopped by
  // its own first write runs once more, and then it stays up.
  await Bun.sleep(4_000)
  const settled = await starts(app)
  await Bun.sleep(3_000)
  expect(await starts(app)).toBe(settled)
  expect(settled).toBeLessThanOrEqual(3)
}, 60_000)

it('a server writing one ignored file before ready, behind the arm, starts no cycle', async () => {
  const root = await makeWorkspace({ prefix: 'vx-watch-server-boot-one-' })
  const outside = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-server-boot-one-out-'))
  made.push(root, outside)
  const go = path.join(outside, 'go')
  const app = await addProject(
    root,
    'app',
    `export default { tasks: {
      dev: {
        exec: { command: 'while [ ! -f ${go} ]; do sleep 0.02; done; mkdir -p .gen; echo x > .gen/a.txt; echo up; exec sleep 600', persistent: { readyWhen: 'up' } },
      },
      e2e: { exec: { command: 'echo e2e' }, dependsOn: ['dev'] },
    } }`,
  )
  await writeFile(path.join(app, '.gitignore'), '.gen/\n')
  watch = startWatch(root, [], {}, 'app#e2e')
  const w = watch
  await until(() => w.out().includes('watching'), 'the watching marker')
  await writeFile(go, '')
  await until(() => w.out().includes('app#e2e'), 'app#e2e to run')
  await Bun.sleep(1_500)
  expect(w.cycles()).toBe(0)
}, 40_000)

// Two servers of one project booting one after the other, each writing a
// file with new bytes as it boots: the guard remembered only the last
// interrupt's paths, so each boot was stopped by the other's write, forever.
it('two servers booting in turn, each writing an ignored file, settle', async () => {
  const root = await makeWorkspace({ prefix: 'vx-watch-server-boot-chain-' })
  const app = await addProject(
    root,
    'app',
    `export default { tasks: {
      api: {
        exec: { command: 'echo s >> starts.txt; sleep 1; mkdir -p .gen; echo $$ > .gen/api.txt; echo up; exec sleep 600', persistent: { readyWhen: 'up' } },
      },
      web: {
        exec: { command: 'sleep 1; mkdir -p .gen; echo $$ > .gen/web.txt; echo up; exec sleep 600', persistent: { readyWhen: 'up' } },
        dependsOn: ['api'],
      },
      e2e: { exec: { command: 'echo e2e' }, dependsOn: ['web'] },
    } }`,
  )
  made.push(root)
  await writeFile(path.join(app, '.gitignore'), '.gen/\nstarts.txt\n')
  watch = startWatch(root, [], {}, 'app#e2e')
  const w = watch
  await until(() => w.out().includes('app#e2e'), 'app#e2e to run', 30_000)
  await Bun.sleep(2_000)
  const settled = await starts(app)
  await Bun.sleep(4_000)
  expect(await starts(app)).toBe(settled)
}, 60_000)

// One server up in its project while another still boots in its own: the
// guard counted only the booting servers' projects, so the first one's
// write stopped the other's boot every cycle.
it('a server already up writing while the server of another project boots: they settle', async () => {
  const root = await makeWorkspace({ prefix: 'vx-watch-server-boot-two-' })
  made.push(root)
  const api = await addProject(
    root,
    'api',
    `export default { tasks: {
      dev: {
        exec: { command: 'echo s >> starts.txt; sleep 1; mkdir -p .gen; echo $$ > .gen/api.txt; echo up; exec sleep 600', persistent: { readyWhen: 'up' } },
      },
      e2e: { exec: { command: 'echo e2e' }, dependsOn: ['dev', 'web#dev'] },
    } }`,
  )
  const web = await addProject(
    root,
    'web',
    `export default { tasks: {
      dev: {
        exec: { command: 'echo s >> starts.txt; sleep 2; mkdir -p .gen; echo $$ > .gen/web.txt; echo up; exec sleep 600', persistent: { readyWhen: 'up' } },
      },
      e2e: { exec: { command: 'echo e2e' }, dependsOn: ['dev'] },
    } }`,
  )
  for (const dir of [api, web]) await writeFile(path.join(dir, '.gitignore'), '.gen/\nstarts.txt\n')
  watch = startWatch(root, ['--all'], {}, 'e2e')
  const w = watch
  await until(() => w.out().includes('api#e2e'), 'api#e2e to run', 30_000)
  // A CI runner may stand still for seconds: up to 40 s for 4 s without another start.
  let settled = -1
  for (let i = 0; i < 10 && settled !== (settled = await starts(api)); i++) await Bun.sleep(4_000)
  expect(await starts(api)).toBe(settled)
  expect(settled).toBeLessThanOrEqual(5)
}, 90_000)

// On a loaded CI Mac the events of a boot's writes came after the cycle had
// ended and stopped the server only its e2e needs: no server was left to own
// them, and each boot started the next cycle, once a second (2027-01-01).
it.each([
  ['a server of that cycle wrote', ['app'], undefined],
  ['CONTROL: no server of it may have written', [], 'app types.txt'],
])('an ignored file heard after its cycle that %s', async (_, servers, want) => {
  const root = await realpath(await makeWorkspace({ prefix: 'vx-watch-late-event-' }))
  made.push(root)
  const app = path.join(root, 'app')
  await mkdir(app)
  Bun.spawnSync(['git', 'init', '-q'], { cwd: root })
  await writeFile(path.join(app, '.gitignore'), 'types.txt\n')
  const judge = new ChangeJudge({
    workspaceRoot: root,
    armedAt: Date.now() - 10_000,
    held: () => false,
    serverDirs: () => [],
    cycleServerDirs: () => servers.map((d) => path.join(root, d)),
    uncached: () => new Set([app]),
  })
  const abs = path.join(app, 'types.txt')
  const from = Date.now() - 1_000
  await writeFile(abs, '1\n')
  const to = Date.now() + 1
  judge.cycle = { from, to, windows: commandWindows() }
  judge.lastCycle = { start: from, end: to }
  judge.pending.set(abs, 'app types.txt')
  judge.sawEvent(abs)
  expect(judge.judge()).toBe(want)
})
