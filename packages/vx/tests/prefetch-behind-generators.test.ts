// A build that reads what `gen` writes has no key before `gen` ran, and each
// asked for its entry only once the build below it had landed: a chain of 30
// took 30 answers of the remote on a fresh machine.

import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import type { RemoteCacheLayer } from '../src/cache/index.js'
import type { Logger } from '../src/report/index.js'
import { run } from './helpers/orchestrator.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const quiet: Logger = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }
const names = ['a', 'b', 'c']
let root: string
const store = new Map<string, { bytes: Uint8Array; task: string }>()
let answer: (task: string) => Promise<void> = async () => {}
const layer: RemoteCacheLayer = {
  async has(hash) {
    return store.has(hash) ? {} : null
  },
  async get(hash) {
    const held = store.get(hash)
    if (held === undefined) return null
    await answer(held.task)
    return { body: new Blob([held.bytes.slice()]), durationMs: 60_000 }
  },
  async put(hash, body, about) {
    store.set(hash, { bytes: await body.bytes(), task: about?.taskId ?? '' })
  },
}

beforeEach(async () => {
  store.clear()
  answer = async () => {}
  root = await makeWorkspace({ prefix: 'vx-behind-gen-' })
  for (const [i, name] of names.entries()) {
    const below = i === 0 ? [] : [`${names[i - 1]}#build`]
    await addProject(root, name, {
      config: `export default { tasks: {
        gen: { exec: { command: 'mkdir -p gen; cat src/a > gen/g' }, inputs: { files: ['src/**'] }, outputs: { files: ['gen/**'] }, cache: true },
        build: { dependsOn: ${JSON.stringify(['gen', ...below])}, exec: { command: 'mkdir -p dist; cat src/a gen/g > dist/o' },
          inputs: { files: ['src/**', 'gen/**'], tasks: ${JSON.stringify(below)} }, outputs: { files: ['dist/**'] }, cache: true },
      } }`,
      files: { 'src/a': `${name}\n` },
    })
  }
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

it('asks for every build behind a generator before the first one is answered', async () => {
  const go = () => run({ cwd: root, tasks: ['build'], log: quiet, remoteCache: layer })
  expect((await go()).ok).toBe(true)
  await rm(path.join(root, '.vx/cache'), { recursive: true, force: true })
  for (const name of names)
    for (const dir of ['gen', 'dist'])
      await rm(path.join(root, 'packages', name, dir), { recursive: true })
  const asked = new Set<string>()
  const all = Promise.withResolvers<void>()
  answer = async (task) => {
    if (!task.endsWith('#build')) return
    asked.add(task)
    if (asked.size === names.length) all.resolve()
    // Only a run that asks for one at a time waits it out: a busy machine took over 2 s.
    await Promise.race([all.promise, Bun.sleep(5_000)])
    answeredAt ??= asked.size
  }
  let answeredAt: number | undefined
  const r = await go()
  expect(r.outcomes.map((o) => o.status)).toEqual(Array(6).fill('cache-hit-remote'))
  expect(answeredAt).toBe(3)
}, 30_000)
