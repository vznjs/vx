// Every hit of a run dates its files the same moment. Restored side by side
// and each dated when it was written, a dependency's files came out newer than
// its dependant's: `tsc -b` and make then rebuilt the dependency inside the
// edited package's task, whose result was never saved on a fresh machine.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { git } from './helpers/workspace.js'
import { vxSync } from './helpers/vx.js'

const TIMEOUT = 60_000

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-restore-order-'))
  await Bun.write(path.join(root, 'package.json'), JSON.stringify({ name: 'root', private: true }))
  await Bun.write(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "*"\n')
  await Bun.write(path.join(root, '.gitignore'), 'dist\n')
  await writeLocalWorkspace(root)
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function project(name: string, command: string, dep?: string, cache = true): Promise<void> {
  const dir = path.join(root, name)
  await Bun.write(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0' }))
  await Bun.write(path.join(dir, 'in'), '1\n')
  await Bun.write(
    path.join(dir, 'vx.config.mjs'),
    `export default { tasks: { build: {
       exec: { command: ${JSON.stringify(command)} },
       ${dep === undefined ? '' : `dependsOn: ['${dep}#build'],`}
       inputs: { files: ['in'] }, outputs: { files: ['dist/**'] }, cache: ${cache},
     } } }\n`,
  )
}

const mtime = (rel: string): number => statSync(path.join(root, rel)).mtimeMs
const run = () => vxSync(root, ['run', 'build', '--all'])
const clear = async (...names: string[]) => {
  for (const n of names) await rm(path.join(root, n, 'dist'), { recursive: true, force: true })
}
const start = () => {
  git(root, 'init', '-q')
  git(root, 'add', '-A')
  expect(vxSync(root, ['lock']).code).toBe(0)
  expect(run().code).toBe(0)
}

// `big` is kept as files, `many` inline: each has its own way out of the store.
const COPY = 'mkdir -p dist && cp in dist/out'
const MANY = `mkdir -p dist && for i in $(seq 200); do echo $i > dist/$i; done && cp in dist/out`
const BIG = `mkdir -p dist && head -c 3000000 /dev/urandom > dist/big && cp in dist/out`

it(
  'dates a restored dependency no later than what was built on it',
  async () => {
    await project('a', BIG)
    await project('b', MANY, 'a')
    await project('c', COPY, 'b')
    start()
    await clear('a', 'b', 'c')
    expect(run().code).toBe(0)
    const at = mtime('a/dist/out')
    for (const f of ['a/dist/big', 'b/dist/1', 'b/dist/200', 'b/dist/out', 'c/dist/out'])
      expect([f, mtime(f)]).toEqual([f, at])
  },
  TIMEOUT,
)

it(
  'saves a dependant whose command rebuilds a dependency older than its own',
  async () => {
    await project('a', COPY)
    await project('b', MANY, 'a')
    await project(
      'c',
      'if [ ../b/dist/out -ot ../a/dist/out ]; then echo rebuilt > ../b/dist/out; fi; mkdir -p dist && cat ../b/dist/out in > dist/out',
      'b',
    )
    start()
    await clear('a', 'b', 'c')
    await writeFile(path.join(root, 'c', 'in'), '2\n')
    const edited = run()
    expect(edited.code).toBe(0)
    expect(edited.text).not.toContain('not saved')
    await clear('a', 'b', 'c')
    expect(run().text).toContain('3↓')
  },
  TIMEOUT,
)

it(
  'dates a hit now under a dependency that ran in the same run',
  async () => {
    await project('z', COPY)
    await project('b', COPY)
    // `build` is keyed by what `gen` writes, so it is restored after it.
    await Bun.write(
      path.join(root, 'b', 'vx.config.mjs'),
      `export default { tasks: {
         gen: { exec: { command: 'sleep 0.3; mkdir -p gen && cp in gen/out' },
           inputs: { files: ['in'] }, outputs: { files: ['gen/**'] } },
         build: { dependsOn: ['gen'], exec: { command: 'mkdir -p dist && cp gen/out dist/out' },
           inputs: { files: ['gen/**'], tasks: [] }, outputs: { files: ['dist/**'] }, cache: true },
       } }\n`,
    )
    start()
    await clear('z', 'b')
    const again = run()
    expect(again.text).toContain('2↓')
    // z was restored while gen still slept: the run's moment is before gen's write.
    expect(mtime('z/dist/out')).toBeLessThan(mtime('b/gen/out'))
    expect(mtime('b/dist/out')).toBeGreaterThanOrEqual(Math.floor(mtime('b/gen/out')))
  },
  TIMEOUT,
)
