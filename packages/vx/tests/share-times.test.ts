// Linux's SMB client shows this machine's time for a file until a second after
// its last writer closed it, the server's after: mtime and ctime move once with
// nobody writing. Read as an edit, one build in four was not saved there. The
// disk here is told to be such a share, and `touch` moves the times.

import fs, { writeFileSync } from 'node:fs'
import { readFile, rm, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { packArtifactBytes, packArtifactStream, planArtifact } from '../src/cache/archive.js'
import { momentNow, runClockDir, writtenSince } from '../src/memo/index.js'
import { maySettle, seeBytes } from '../src/memo/share-bytes.js'
import { OutputGuard } from '../src/orchestrator/attempt-outputs.js'
import type { Logger } from '../src/report/index.js'
import { run } from './helpers/orchestrator.js'
import { addProject, gitInitCommit, makeWorkspace } from './helpers/workspace.js'
import { warnOnMove } from './helpers/warn-on-move.js'

warnOnMove()

const SMB2 = 0xfe534d42
const log: Logger = {
  status: () => {},
  taskStdout: () => {},
  taskStderr: () => {},
  taskComplete: () => {},
}

let root = ''
let statfs: { mockRestore(): void } | undefined
const onShare = (): void => {
  const real = fs.statfsSync
  statfs = spyOn(fs, 'statfsSync').mockImplementation(((p: string) => ({
    ...Object(real(p)),
    type: SMB2,
  })) as typeof fs.statfsSync)
}
beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-share-times-' })
})
afterEach(async () => {
  statfs?.mockRestore()
  statfs = undefined
  await rm(root, { recursive: true, force: true })
})

// Linux alone names its file system.
describe.skipIf(process.platform !== 'linux')('on an SMB share', () => {
  // The stamp's file is held open, so this machine dates it; git's are the server's.
  it('a write dated a moment before a key still counts as after it', () => {
    onShare()
    const dir = path.join(root, '.vx')
    runClockDir(dir, root)
    const at = momentNow()
    expect(writtenSince({ dev: fs.lstatSync(root).dev, ctimeMs: at - 5.5 }, at, 20)).toBe(true)
  })

  it.each<[string, number, 'bytes' | 'stream']>([
    ['small', 10, 'bytes'],
    ['large', 3_000_000, 'bytes'],
    ['streamed', 3_000_000, 'stream'],
  ])('a %s output is saved when only its times move', async (_, size, how) => {
    const file = path.join(root, 'out')
    const pack = async (at: string, meanwhile: () => Promise<unknown>): Promise<unknown> => {
      await writeFile(file, Buffer.alloc(size, 'a'))
      const plan = await planArtifact({
        key: 'k',
        stdout: '',
        outputs: new Map([['outputs/out', file]]),
        root: at,
        projectDir: root,
      })
      await meanwhile()
      return how === 'bytes'
        ? packArtifactBytes(plan)
        : new Response(packArtifactStream(plan)).bytes()
    }
    const later = new Date(Date.now() + 1300)
    const settle = () => utimes(file, later, later)
    // Anywhere else a moved time is an edit.
    // (A root of its own: a run asks each disk once.)
    await expect(pack(`${root}/`, settle)).rejects.toThrow('changed while it was saved')
    onShare()
    expect(await pack(root, settle)).toBeInstanceOf(Uint8Array)
  })

  it('an output whose bytes change while it is packed is refused', async () => {
    onShare()
    const file = path.join(root, 'out')
    await writeFile(file, Buffer.alloc(3_000_000, 'a'))
    const plan = await planArtifact({
      key: 'k',
      stdout: '',
      outputs: new Map([['outputs/out', file]]),
      root,
    })
    const reader = packArtifactStream(plan).getReader()
    const rest = async (): Promise<void> => {
      for (let read = 0, edited = false; ;) {
        const { done, value } = await reader.read()
        if (done) return
        read += value.byteLength
        if (edited || read < 100_000) continue
        edited = true
        await writeFile(file, Buffer.alloc(3_000_000, 'b'))
        const later = new Date(Date.now() + 1300)
        await utimes(file, later, later)
      }
    }
    await expect(rest()).rejects.toThrow('changed while it was saved')
  })

  it.each<[string, number, 'bytes' | 'stream']>([
    ['small', 10, 'bytes'],
    ['large', 3_000_000, 'bytes'],
    ['streamed', 3_000_000, 'stream'],
  ])('a %s output edited before it is packed is refused', async (_, size, how) => {
    onShare()
    const file = path.join(root, 'out')
    await writeFile(file, Buffer.alloc(size, 'a'))
    const plan = await planArtifact({
      key: 'k',
      stdout: '',
      outputs: new Map([['outputs/out', file]]),
      root,
    })
    await writeFile(file, Buffer.alloc(size, 'b'))
    const pack = async (): Promise<unknown> =>
      how === 'bytes' ? packArtifactBytes(plan) : new Response(packArtifactStream(plan)).bytes()
    await expect(pack()).rejects.toThrow('changed while it was saved')
  })

  it('a file that moves while it is read is not vouched for', async () => {
    const file = path.join(root, 'out')
    await writeFile(file, Buffer.alloc(5_000_000, 'a'))
    expect((await seeBytes(file, 'k', () => true))?.st.size).toBe(5_000_000)
    const seen = seeBytes(file, 'k', () => true)
    // The first look is done before `seeBytes` first waits.
    writeFileSync(file, Buffer.alloc(5_000_000, 'b'))
    expect(await seen).toBeUndefined()
  })

  it.each<[string, string, string]>([
    ['is saved when only the times of a source just written move', 'touch src/a', 'cache-hit'],
    ['is not when its bytes do', 'printf b > src/a', 'success'],
    ['is not when a source is written long after', 'sleep 2.1; touch src/a', 'success'],
  ])('a build %s', async (_, meanwhile, next) => {
    const command = `mkdir -p dist && cat src/a > dist/o && if test -e ../../go; then ${meanwhile}; fi`
    const app = await addProject(root, 'app', {
      config: `export default { tasks: { build: { exec: { command: ${JSON.stringify(command)} }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }`,
      files: { 'src/a': 'x' },
    })
    await writeFile(path.join(root, '.gitignore'), 'dist\n.vx/cache\ngo\n')
    gitInitCommit(root)
    onShare()
    const build = () => run({ cwd: root, tasks: ['build'], projects: ['app'], log })
    await writeFile(path.join(root, 'go'), '')
    await writeFile(path.join(app, 'src/a'), 'a')
    expect((await build()).ok).toBe(true)
    await rm(path.join(root, 'go'))
    await writeFile(path.join(app, 'src/a'), 'a')
    expect((await build()).outcomes.map((o) => o.status)).toEqual([next as 'success'])
  })

  it('a source the server dated past the start, before the key, is not an edit', () => {
    onShare()
    const now = Date.now()
    expect(maySettle(`${root}/x`, now, now)).toBe(true)
    expect(maySettle(`${root}/x`, now, now + 1_500)).toBe(true)
    expect(maySettle(`${root}/x`, now, now + 2_500)).toBe(false)
    expect(maySettle(`${root}/x`, undefined, now)).toBe(false)
  })

  it('a build is not saved when another task edits its source and puts it back', async () => {
    const task = (command: string, rest: string) =>
      `{ exec: { command: ${JSON.stringify(command)} }, ${rest} }`
    const app = await addProject(root, 'app', {
      config: `export default { tasks: {
        build: ${task('mkdir -p dist && sleep 0.4 && cat src/a > dist/o && sleep 0.6', "inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true")},
        other: ${task('test ! -e ../../go || { sleep 0.2; printf b > src/a; sleep 0.5; printf a > src/a; }', '')},
      } }`,
      files: { 'src/a': 'x' },
    })
    await writeFile(path.join(root, '.gitignore'), 'dist\n.vx/cache\ngo\n')
    gitInitCommit(root)
    onShare()
    await writeFile(path.join(root, 'go'), '')
    await writeFile(path.join(app, 'src/a'), 'a')
    await run({ cwd: root, tasks: ['build', 'other'], projects: ['app'], log, concurrency: 2 })
    expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('b')
    await rm(path.join(root, 'go'))
    await run({ cwd: root, tasks: ['build'], projects: ['app'], log })
    expect(await readFile(path.join(app, 'dist/o'), 'utf8')).toBe('a')
  })

  it.each([['is not saved when its bytes do', 'edited', 'success']])(
    'a committed output judged as its command ended %s',
    async (_, bytes, again) => {
      const app = await addProject(root, 'app', {
        config: `export default { tasks: { build: { exec: { command: 'cat src/a > dist/o' },
        inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'], clean: false }, cache: true } } }`,
        files: { 'src/a': 'a', 'dist/o': 'old' },
      })
      await writeFile(path.join(root, '.gitignore'), '.vx/cache\n')
      gitInitCommit(root)
      onShare()
      const file = path.join(app, 'dist/o')
      const { noteOwn } = OutputGuard.prototype
      const judged = spyOn(OutputGuard.prototype, 'noteOwn').mockImplementation(async function (
        this: OutputGuard,
        passed: boolean,
      ) {
        await noteOwn.call(this, passed)
        await writeFile(file, bytes)
        const later = new Date(Date.now() + 1300)
        await utimes(file, later, later)
      })
      const build = () => run({ cwd: root, tasks: ['build'], projects: ['app'], log })
      try {
        await build()
        expect(judged).toHaveBeenCalledTimes(1)
      } finally {
        judged.mockRestore()
      }
      await writeFile(file, 'a')
      expect((await build()).outcomes.map((o) => o.status)).toEqual([again as 'success'])
    },
  )

  const chain = async (meanwhile: string): Promise<string[]> => {
    const task = (command: string, deps: string, files: string) =>
      `export default { tasks: { build: { ${deps} exec: { command: ${JSON.stringify(command)} }, inputs: { files: ['src/**'] }, outputs: { files: [${files}] }, cache: true } } }`
    await addProject(root, 'lib', {
      config: task('mkdir -p dist && cat src/a > dist/o', '', "'dist/**'"),
      files: { 'src/a': 'aaaa' },
    })
    await addProject(root, 'app', {
      config: task(
        `mkdir -p dist && cat ../lib/dist/o > dist/o && ${meanwhile}`,
        "dependsOn: ['lib#build'],",
        "'dist/**'",
      ),
      files: { 'src/a': 'b' },
    })
    await writeFile(path.join(root, '.gitignore'), 'dist\n.vx/cache\n')
    gitInitCommit(root)
    onShare()
    const first = await run({ cwd: root, tasks: ['build'], projects: ['app'], log })
    expect(first.ok).toBe(true)
    const again = await run({ cwd: root, tasks: ['build'], projects: ['app'], log })
    expect(await readFile(path.join(root, 'packages/app/dist/o'), 'utf8')).toBe('aaaa')
    return again.outcomes.map((o) => `${o.node.id} ${o.status}`).sort()
  }

  it("a dependant is saved when only its dependency's times move", async () => {
    expect(await chain('touch -d "+2 seconds" ../lib/dist/o')).toEqual([
      'app#build cache-hit',
      'lib#build cache-hit',
    ])
  })

  it("a dependant is not saved when its dependency's bytes move", async () => {
    expect(await chain('test ! -e ../../go || printf bbbb > ../lib/dist/o')).toEqual([
      'app#build cache-hit',
      'lib#build cache-hit',
    ])
    await writeFile(path.join(root, 'go'), '')
    await writeFile(path.join(root, 'packages/app/src/a'), 'c')
    await run({
      cwd: root,
      tasks: ['build'],
      projects: ['app'],
      log,
    })
    await rm(path.join(root, 'go'))
    const next = await run({ cwd: root, tasks: ['build'], projects: ['app'], log })
    expect(next.outcomes.find((o) => o.node.id === 'app#build')?.status).toBe('success')
  })
})
