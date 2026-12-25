// A dependant that reads all of a dependency's `dist` read a file something else
// put there (a build run by hand, a bundler left open), and the save filed it:
// only the files the dependency's entry names were looked at. A sandboxed
// dependant is known not to have written it.

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { Logger } from '../src/report/index.js'
import { run } from './helpers/orchestrator.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

const available = await sandboxAvailable('added dependency outputs test')

let root: string
let marks: string
let status: string[]
const logger: Logger = {
  status: (line) => status.push(line),
  taskStdout: () => {},
  taskStderr: () => {},
  taskComplete: () => {},
}

beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-upstream-added-', edges: { app: ['lib'] } })
  marks = await mkdtemp(path.join(os.tmpdir(), 'vx-upstream-added-marks-'))
  status = []
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  await rm(marks, { recursive: true, force: true })
})

const WAIT = (marks: string): string =>
  `touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done`

const BOX = (marks: string): string =>
  `sandbox: { allow: { read: ['/'], write: ['dist/', '${marks}/'] } }`

describe.skipIf(!available)('a file added to a dependency output', () => {
  it.each([
    ['beside its files', false, 'dist/b', 'written'],
    ['in a new folder', false, 'dist/new/deep/b', 'written'],
    ['in a folder of its folders', false, 'dist/sub/b', 'written'],
    ['beside its root outputs', true, 'dist/b', 'written'],
    ['in an output folder it did not make', false, 'types/b', 'written'],
    ['in a folder of packages', false, 'dist/node_modules/p/b', 'written'],
    ['in a folder moved there', false, 'dist/moved/b', 'moved'],
    ['by a copy that keeps folder times', false, 'dist/sub/b', 'copied'],
  ])(
    'a file added to a dependency output %s mid-run is not replayed',
    async (_, atRoot, file, how) => {
      const whole = how === 'moved'
      const lib = await addProject(root, 'lib', {
        config: `export default { tasks: { build: {
        exec: { command: 'mkdir -p ${atRoot ? '../../out/' : ''}dist/sub/own && cd ${atRoot ? '../../out/' : ''}dist && echo A > a && echo A > sub/own/a' },
        inputs: { files: ['src/**'] }, outputs: { ${atRoot ? "files: [], workspaceFiles: ['out/dist/**']" : "files: ['dist/**', 'types/**']"} }, cache: true,
      } } }`,
        files: { 'src/a': 'A\n' },
      })
      const out = atRoot ? path.join(root, 'out') : lib
      const app = await addProject(root, 'app', {
        config: `export default { tasks: { build: {
        exec: { command: '${WAIT(marks)} && mkdir -p dist && (cd ${out} && find dist types -type f 2>/dev/null | LC_ALL=C sort) > dist/o', ${BOX(marks)} },
        dependsOn: ['^build'], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
      } } }`,
        files: { 'src/a': 'x\n' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\ntypes/\n')
      gitIn(root)('add', '-A')
      gitIn(root)('commit', '-q', '-m', 'fixture')
      const made = whole ? path.join(marks, 'made') : path.dirname(path.join(out, file))
      const add = async () => {
        await mkdir(made, { recursive: true })
        await writeFile(path.join(made, 'b'), 'STRAY\n')
      }
      // Built before the run, and moved in with its files' times.
      if (whole) await add()
      await Bun.sleep(20)

      const running = run({ cwd: root, tasks: ['build'], log: logger })
      while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
      if (whole) await rename(made, path.dirname(path.join(out, file)))
      else await add()
      if (how === 'copied') await utimes(made, 1, 1)
      await writeFile(path.join(marks, 'go'), '')
      expect((await running).ok).toBe(true)
      expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toContain('/b')
      expect(status.filter((l) => l.includes('changed while it ran')).join()).toContain(file)

      await rm(path.join(out, 'dist'), { recursive: true })
      await rm(path.join(out, 'types'), { recursive: true, force: true })
      await rm(path.join(app, 'dist'), { recursive: true })
      expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(true)
      expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('dist/a\ndist/sub/own/a\n')
      // Saved then, and nothing more is said of it.
      status = []
      const again = await run({ cwd: root, tasks: ['build'], log: logger })
      expect(again.outcomes.map((o) => o.status)).toEqual(['cache-hit', 'cache-hit'])
      expect(status.filter((l) => l.includes('changed'))).toEqual([])
    },
    30_000,
  )

  it('a file added to an output further below is not replayed', async () => {
    const lib = await addProject(root, 'lib', {
      config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && echo A > dist/a' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
      files: { 'src/a': 'A\n' },
    })
    await addProject(root, 'mid', {
      config: `export default { tasks: { build: { dependsOn: ['lib#build'],
      exec: { command: 'mkdir -p dist && echo M > dist/m' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
      files: { 'src/a': 'A\n' },
    })
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { build: { dependsOn: ['mid#build'],
      exec: { command: '${WAIT(marks)} && mkdir -p dist && ls ../lib/dist > dist/o', ${BOX(marks)} },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
      files: { 'src/a': 'x\n' },
    })
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'fixture')

    const running = run({ cwd: root, tasks: ['build'], log: logger })
    while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
    await writeFile(path.join(lib, 'dist/b'), 'STRAY\n')
    await writeFile(path.join(marks, 'go'), '')
    expect((await running).ok).toBe(true)
    expect(status.filter((l) => l.includes('changed after lib#build left it')).length).toBe(1)

    await rm(path.join(lib, 'dist'), { recursive: true })
    await rm(path.join(app, 'dist'), { recursive: true })
    expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(true)
    expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('a\n')
  }, 30_000)

  // A step after the build that says nothing of the file it adds: the dependant
  // runs after it on every run, and reads the same each time. The link it lays
  // again hides no stray.
  it('a file a step adds before the dependant starts costs no save, a stray beside it does', async () => {
    const stamp = `stamp: { dependsOn: ['lib#build'],
      exec: { command: 'sleep 0.1; echo S > ../lib/dist/s; ln -sfn a ../lib/dist/cur; sleep 0.1' },
      inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: false }`
    const lib = await addProject(root, 'lib', {
      config: `export default { tasks: {
        build: { exec: { command: 'mkdir -p dist && echo A > dist/a && ln -sfn a dist/cur' },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
        ${stamp}
      } }`,
      files: { 'src/a': 'A\n' },
    })
    await addProject(root, 'mid', {
      config: `export default { tasks: { build: { dependsOn: ['lib#build', 'lib#stamp'],
        exec: { command: 'mkdir -p dist && ls ../lib/dist > dist/o' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
      } } }`,
      files: { 'src/a': 'x\n' },
    })
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { build: { dependsOn: ['mid#build'],
        exec: { command: '${WAIT(marks)} && mkdir -p dist && ls ../lib/dist > dist/o', ${BOX(marks)} },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
      } } }`,
      files: { 'src/a': 'x\n' },
    })
    const go = async (stray: boolean) => {
      status = []
      const running = run({ cwd: root, tasks: ['build'], log: logger })
      if (stray) {
        while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
        await writeFile(path.join(lib, 'dist/z'), 'STRAY\n')
        await writeFile(path.join(marks, 'go'), '')
      }
      const r = await running
      expect(r.ok).toBe(true)
      return (id: string) => r.outcomes.find((o) => o.node.id.endsWith(id))!.status
    }
    await writeFile(path.join(marks, 'go'), '')
    await go(false)
    const again = await go(false)
    expect([again('mid#build'), again('app#build')]).toEqual(['cache-hit', 'cache-hit'])
    expect(status.filter((l) => l.includes('changed'))).toEqual([])

    await rm(path.join(marks, 'go'))
    await rm(path.join(marks, 'started'))
    await writeFile(path.join(app, 'src/a'), 'y\n')
    await go(true)
    expect(status.filter((l) => l.includes('`packages/lib/dist/z`')).length).toBe(1)
    await writeFile(path.join(marks, 'go'), '')
    expect((await go(false))('app#build')).toBe('success')
    expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('a\ncur\ns\n')
  }, 30_000)

  // It is not looked at itself, as it may be there to add the file: what is
  // built on it is, at the run's end.
  it('a file added while an uncached task reads it is in no entry above that task', async () => {
    const lib = await addProject(root, 'lib', {
      config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && echo A > dist/a' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
      files: { 'src/a': 'A\n' },
    })
    await addProject(root, 'app', {
      config: `export default { tasks: { build: { dependsOn: ['lib#build'],
      exec: { command: '${WAIT(marks)} && mkdir -p dist && ls ../lib/dist > dist/o', ${BOX(marks)} },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: false,
    } } }`,
      files: { 'src/a': 'x\n' },
    })
    const pack = await addProject(root, 'pack', {
      config: `export default { tasks: { build: { dependsOn: ['app#build'],
      exec: { command: 'mkdir -p dist && cp ../app/dist/o dist/o' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
      files: { 'src/a': 'x\n' },
    })
    const running = run({ cwd: root, tasks: ['build'], log: logger })
    while (!existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
    await writeFile(path.join(lib, 'dist/z'), 'STRAY\n')
    await writeFile(path.join(marks, 'go'), '')
    expect((await running).ok).toBe(true)
    expect(await readFile(path.join(pack, 'dist/o'), 'utf8')).toBe('a\nz\n')

    await rm(path.join(lib, 'dist'), { recursive: true })
    expect((await run({ cwd: root, tasks: ['build'], log: logger })).ok).toBe(true)
    expect(await readFile(path.join(pack, 'dist/o'), 'utf8')).toBe('a\n')
  }, 30_000)

  it('a page a server of another package adds costs a sandboxed test no save', async () => {
    await addProject(root, 'app', {
      config: `export default { tasks: { build: {
        exec: { command: 'mkdir -p dist && cp src/a dist/index' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }`,
      files: { 'src/a': 'A\n' },
    })
    await addProject(root, 'e2e', {
      config: `export default { tasks: {
        serve: { dependsOn: ['app#build'], inputs: { files: ['src/**'] },
          exec: { command: 'echo ready; sleep 0.5; echo S > ../app/dist/slug; exec sleep 100', persistent: { readyWhen: 'ready' } } },
        e2e: { dependsOn: ['app#build', 'serve'],
          exec: { command: 'while [ ! -f ../app/dist/slug ]; do sleep 0.01; done; mkdir -p dist && echo ok > dist/r', ${BOX(marks)} },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
      } }`,
      files: { 'src/a': 'x\n' },
    })
    const go = async () => {
      const r = await run({ cwd: root, tasks: ['e2e'], log: logger })
      expect(r.ok).toBe(true)
      return r.outcomes.find((o) => o.node.id.endsWith('#e2e'))!.status
    }
    expect(await go()).toBe('success')
    expect(await go()).toBe('cache-hit')
  }, 30_000)
})
