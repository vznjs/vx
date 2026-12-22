// Two samples of the plugin guide, cut out of the page and run: a sample
// that type-checks may still drop the words after `--`.
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, it } from 'bun:test'
import type { ExecuteRequest, TaskExecutor, VxPlugin } from '@vzn/vx'

const SITE = path.resolve(import.meta.dir, '..')

let dir: string
beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'vx-guide-runs-'))
  await mkdir(path.join(dir, 'node_modules/@vzn'), { recursive: true })
  await symlink(path.join(SITE, 'node_modules/@vzn/vx'), path.join(dir, 'node_modules/@vzn/vx'))
  await writeFile(path.join(dir, 'package.json'), '{ "name": "guide", "type": "module" }')
})
afterAll(() => rm(dir, { recursive: true, force: true }))

/** The plugin `name` of the guide, as its page prints it. */
async function sample(name: string): Promise<VxPlugin> {
  const page = await Bun.file(path.join(SITE, 'src/content/docs/docs/writing-plugins.mdx')).text()
  const block = [...page.matchAll(/```ts\n([\s\S]*?)```/g)]
    .map((m) => m[1]!)
    .find((b) => b.includes(`export function ${name}()`))
  const file = path.join(dir, `${name}.ts`)
  await writeFile(file, block!)
  return ((await import(file)) as Record<string, () => VxPlugin>)[name]!()
}

const request = (command: string, forwardArgs: string[], signal?: AbortSignal): ExecuteRequest =>
  ({
    command,
    forwardArgs,
    signal,
    cwd: dir,
    env: { PATH: process.env['PATH'] },
    onStdout() {},
    onStderr() {},
  }) as unknown as ExecuteRequest

it('the executor sample passes the words after --, and starts nothing once stopped', async () => {
  const executor = (await (await sample('nice')).executor!({} as never)) as TaskExecutor
  const said = await executor.execute(request('echo run e2e', ['--grep', 'log in']))
  expect([said.exitCode, said.stdout]).toEqual([0, 'run e2e --grep log in\n'])
  const stopped = await executor.execute(request('echo ran', [], AbortSignal.abort('SIGTERM')))
  expect([stopped.exitCode, stopped.stdout]).toEqual([143, ''])
})

it('the executor sample ends a command that ignores SIGTERM', async () => {
  const executor = (await (await sample('nice')).executor!({} as never)) as TaskExecutor
  const stop = new AbortController()
  const started = Date.now()
  setTimeout(() => stop.abort('SIGTERM'), 100)
  const r = await executor.execute(request("trap '' TERM; sleep 30", [], stop.signal))
  expect([r.exitCode, Date.now() - started < 10_000]).toEqual([137, true])
}, 30_000)

it('the log sample prints each run of a watch once', async () => {
  const plugin = await sample('taskLog')
  const printed: unknown[] = []
  const log = console.log
  console.log = (line: unknown) => void printed.push(line)
  try {
    for (const id of ['a#one', 'a#two']) {
      let done!: (task: { id: string }, outcome: { status: string }) => void
      await plugin.setup!({ on: (_: string, fn: typeof done) => (done = fn) } as never)
      done({ id }, { status: 'success' })
      await plugin.teardown!()
    }
  } finally {
    console.log = log
  }
  expect(printed).toEqual(['a#one success', 'a#two success'])
})
