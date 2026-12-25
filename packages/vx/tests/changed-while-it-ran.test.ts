// What a run says and does when a file under a task moved while it ran: the
// line names what moved and who moved it, or the advice cannot work.
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { FS_CLOCK_TICK_MS } from '../src/memo/index.js'
import { doneAt } from '../src/orchestrator/input-recheck.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { pluginSource } from './helpers/plugin.js'
import { vx } from './helpers/vx.js'

const LIB = `lib: { exec: { command: 'mkdir -p dist && cat src/a > dist/o' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true }`

describe('a file under a task moved while it ran', () => {
  let root: string
  let dir: string
  const git = (...args: string[]) =>
    Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root })
  const project = async (tasks: string): Promise<void> => {
    dir = await addProject(root, 'app', `export default { tasks: { ${tasks} } }`)
    await mkdir(path.join(dir, 'src'), { recursive: true })
    await writeFile(path.join(dir, 'src/a'), 'one\n')
  }
  const commit = (): void => {
    git('add', '-A')
    git('commit', '-qm', 'x')
  }
  const lines = (text: string): string[] => text.split('\n').filter((l) => l.startsWith('[vx]'))
  beforeEach(async () => {
    root = await makeWorkspace({ prefix: 'vx-moved-' })
    await writeFile(path.join(root, '.gitignore'), 'dist/\nout/\n')
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  // Each leaves a folder's change time later than its date, as a rename does, and moves no file.
  for (const [what, command] of [
    ['chmods its folder', 'chmod 700 .'],
    ['chmods the workspace', 'chmod 700 "$(git rev-parse --show-toplevel)"'],
    ['copies a dated folder onto its own', 'cp -a ../dated/. .'],
  ] as const)
    it(`a task that ${what} is saved`, async () => {
      await project(
        `build: { exec: { command: 'mkdir -p dist; cat src/a > dist/o; ${command}' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true }`,
      )
      await mkdir(path.join(dir, 'src'), { recursive: true })
      await writeFile(path.join(dir, 'src', 'a'), 'a')
      const dated = path.join(dir, '../dated')
      await mkdir(dated, { recursive: true })
      await utimes(dated, 1.7e9, 1.7e9)
      commit()
      const r = await vx(root, ['run', 'build', '--all'])
      expect(r.code).toBe(0)
      expect(r.text).not.toContain('changed after its key was taken')
      expect(r.text).toMatch(/local 1↑/)
    }, 30_000)

  // A rename moves no time of the files inside: the entry held the other folder's build.
  for (const put of ['left', 'put back'] as const)
    it(`a source folder moved while the task runs, and ${put}: nothing is saved`, async () => {
      await project(
        `build: { exec: { command: 'mkdir -p dist; touch dist/on; while [ ! -e dist/go ]; do sleep 0.02; done; cat src/one/a src/two/a > dist/o; touch dist/read; while [ ! -e dist/end ]; do sleep 0.02; done; rm dist/on dist/go dist/read dist/end' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true }`,
      )
      for (const n of ['one', 'two']) {
        await mkdir(path.join(dir, 'src', n))
        await writeFile(path.join(dir, 'src', n, 'a'), `${n}\n`)
        await utimes(path.join(dir, 'src', n, 'a'), 1.7e9, 1.7e9)
      }
      commit()
      const at = (f: string) => path.join(dir, f)
      const until = async (f: string): Promise<void> => {
        while (!existsSync(at(f))) await Bun.sleep(5)
      }
      const swap = async (): Promise<void> => {
        await rename(at('src/one'), path.join(root, 'aside'))
        await rename(at('src/two'), at('src/one'))
        await rename(path.join(root, 'aside'), at('src/two'))
      }
      // Older than the run by more than any clock's tick.
      await Bun.sleep(2_100)
      const run = vx(root, ['run', 'build', '--all'])
      await until('dist/on')
      await swap()
      await writeFile(at('dist/go'), '')
      await until('dist/read')
      if (put === 'put back') await swap()
      await writeFile(at('dist/end'), '')
      const r = await run
      expect(r.code).toBe(0)
      expect(await readFile(at('dist/o'), 'utf8')).toBe('two\none\n')
      expect(r.text).toContain('changed after its key was taken')
      expect(r.text).not.toMatch(/local 1↑/)
    }, 30_000)

  it("a library's source folder moved, and put back, while the app that reads it builds: nothing is saved", async () => {
    await project(
      `build: { dependsOn: ['lib#build'], exec: { command: 'mkdir -p dist; touch dist/on; while [ ! -e dist/go ]; do sleep 0.02; done; cat ../lib/src/one/a ../lib/src/two/a > dist/o; touch dist/read; while [ ! -e dist/end ]; do sleep 0.02; done; rm dist/on dist/go dist/read dist/end' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true }`,
    )
    const lib = await addProject(
      root,
      'lib',
      `export default { tasks: { build: { exec: { command: 'mkdir -p dist; echo > dist/o' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }`,
    )
    for (const n of ['one', 'two']) {
      await mkdir(path.join(lib, 'src', n), { recursive: true })
      await writeFile(path.join(lib, 'src', n, 'a'), `${n}\n`)
    }
    commit()
    const at = (f: string) => path.join(dir, f)
    const until = async (f: string): Promise<void> => {
      while (!existsSync(at(f))) await Bun.sleep(5)
    }
    const swap = async (): Promise<void> => {
      await rename(path.join(lib, 'src/one'), path.join(root, 'aside'))
      await rename(path.join(lib, 'src/two'), path.join(lib, 'src/one'))
      await rename(path.join(root, 'aside'), path.join(lib, 'src/two'))
    }
    await Bun.sleep(2_100)
    const run = vx(root, ['run', 'app#build'])
    await until('dist/on')
    await swap()
    await writeFile(at('dist/go'), '')
    await until('dist/read')
    await swap()
    await writeFile(at('dist/end'), '')
    const r = await run
    expect(r.code).toBe(0)
    expect(await readFile(at('dist/o'), 'utf8')).toBe('two\none\n')
    expect(r.text).toContain("an input of lib#build, changed after that task's key was taken")
  }, 30_000)

  // The files in a folder moved out and in again keep their times, a link turned
  // and turned back its target: the entry held the other build's text.
  const AWAY = 'mv dist/d ../../k && mkdir dist/d && echo two > dist/d/a'
  const BACK = 'rm -r dist/d && mv ../../k dist/d'
  for (const [what, read, away, back, over] of [
    ["a folder in a dependency's dist", 'd/a', AWAY, BACK, 'lib'],
    [
      "a dependency's whole dist",
      'd/a',
      'mv dist ../../k && mkdir -p dist/d && echo two > dist/d/a',
      'rm -r dist && mv ../../k dist',
      'lib',
    ],
    ["a link in a dependency's dist", 'cur', 'ln -sfn b dist/cur', 'ln -sfn d/a dist/cur', 'lib'],
    ["a folder in the dist under a dependency's own", 'd/a', AWAY, BACK, 'mid'],
  ] as const)
    it(`${what} swapped, and put back, while the task that reads it builds: nothing is saved`, async () => {
      await project(
        `build: { dependsOn: ['${over}#build'], exec: { command: 'mkdir -p dist; touch dist/on; while [ ! -e dist/go ]; do sleep 0.02; done; cat ../lib/dist/${read} > dist/o; touch dist/read; while [ ! -e dist/end ]; do sleep 0.02; done; rm dist/on dist/go dist/read dist/end' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true }`,
      )
      const lib = await addProject(
        root,
        'lib',
        `export default { tasks: { build: { exec: { command: 'mkdir -p dist/d; echo one > dist/d/a; echo two > dist/b; ln -sfn d/a dist/cur' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }`,
      )
      await addProject(
        root,
        'mid',
        `export default { tasks: { build: { dependsOn: ['lib#build'], exec: { command: 'mkdir -p dist; echo > dist/o' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }`,
      )
      commit()
      const at = (f: string) => path.join(dir, f)
      const until = async (f: string): Promise<void> => {
        while (!existsSync(at(f))) await Bun.sleep(5)
      }
      const sh = (command: string): void => {
        expect(Bun.spawnSync(['sh', '-c', command], { cwd: lib }).exitCode).toBe(0)
      }
      const run = vx(root, ['run', 'app#build'])
      await until('dist/on')
      // Clear of the kernel's tick, which dated the folders as the task ended.
      await Bun.sleep(100)
      sh(away)
      await writeFile(at('dist/go'), '')
      await until('dist/read')
      sh(back)
      await writeFile(at('dist/end'), '')
      const r = await run
      expect(r.code).toBe(0)
      expect(await readFile(at('dist/o'), 'utf8')).toBe('two\n')
      expect(r.text).toMatch(/an output of lib#build,? changed/)
    }, 30_000)

  it('a task over outputs a hit laid, or a later task linked again, is saved', async () => {
    const out = (command: string, more = ''): string =>
      `{ exec: { command: '${command}' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true, ${more} }`
    await writeFile(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource([], '', '{ exclusiveOutputs: false }'),
    )
    await addProject(
      root,
      'lib',
      `export default { tasks: {
        build: ${out('mkdir -p dist/d; echo one > dist/d/a; ln -sfn d/a dist/cur')},
        extra: ${out('ln -sfn d/a dist/cur; echo more > dist/more', `dependsOn: ['build']`)},
      } }`,
    )
    await project(
      `build: ${out('mkdir -p dist; cat src/a ../lib/dist/cur > dist/o', `dependsOn: ['lib#extra']`)}`,
    )
    commit()
    expect((await vx(root, ['run', 'app#build'])).text).toMatch(/local 3↑/)
    await rm(path.join(root, 'packages/lib/dist'), { recursive: true })
    await writeFile(path.join(dir, 'src/a'), 'two\n')
    const r = await vx(root, ['run', 'app#build'])
    expect(r.text).toMatch(/local 2↓ 1↑/)
    expect(r.text).not.toContain('changed')
  }, 30_000)

  // The save lays an absolute link again as the relative one, after its task ended.
  it('a task over a link its dependency made absolute is saved', async () => {
    const out = (command: string, more = ''): string =>
      `{ exec: { command: '${command}' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true, ${more} }`
    await addProject(
      root,
      'lib',
      `export default { tasks: { build: ${out('mkdir -p dist; head -c 40000000 /dev/urandom > dist/a; ln -s "$PWD/dist/a" dist/cur')} } }`,
    )
    await project(
      `build: ${out('mkdir -p dist; head -c 9 ../lib/dist/cur > dist/o', `dependsOn: ['lib#build']`)}`,
    )
    commit()
    const r = await vx(root, ['run', 'app#build'])
    expect(r.text).not.toContain('changed')
    expect(r.text).toMatch(/local 2↑/)
  }, 30_000)

  it("a task's outputs are done at its end, or by their own dates where the disk's clock is ahead", () => {
    const row = { path: 'dist/a', size: 1, mode: 0o644, mtimeMs: 900, ctimeMs: 900 }
    expect(doneAt([row], 1_000)).toBe(1_000 + FS_CLOCK_TICK_MS)
    expect(doneAt([{ ...row, ctimeMs: 5_000 }], 1_000)).toBe(6_000)
  })

  it('names every input the task rewrote, three and a count', async () => {
    const files = ['a', 'b', 'c', 'd', 'e']
    await project(
      `gen: { exec: { command: 'sleep 0.1; touch src/a src/b src/c src/d src/e' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true }`,
    )
    for (const f of files) await writeFile(path.join(dir, 'src', f), `${f}\n`)
    commit()
    const r = await vx(root, ['run', 'gen', '--all'])
    expect(r.code).toBe(0)
    expect(r.text).toMatch(
      /app#gen: `packages\/app\/src\/\w`, `packages\/app\/src\/\w`, `packages\/app\/src\/\w` and 2 more changed after its key was taken/,
    )
    expect(r.text).toContain('if it rewrites them in place')
  }, 30_000)

  it('names the task that rewrote its own source, not the one that waited for it', async () => {
    await project(`
      format: { exec: { command: "sleep 0.1; sed -i.bak 's/one/two/' src/a && rm src/a.bak" }, inputs: { files: ['src/**'] } },
      build: { dependsOn: ['format'], exec: { command: 'mkdir -p dist && cp src/a dist/o' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true }`)
    commit()
    const r = await vx(root, ['run', 'build', '--all'])
    expect(r.code).toBe(0)
    expect(r.text).toContain('an input of app#format, changed after')
    expect(r.text).not.toContain('while app#build ran')
    expect(r.text).toContain('if app#format writes it itself')
  }, 30_000)

  it("a chmod of a dependency's output is named as one", async () => {
    await project(`${LIB},
      pack: { dependsOn: ['lib'], exec: { command: 'sleep 0.1; chmod 755 dist/o; mkdir -p out; cp dist/o out/o' }, inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true }`)
    commit()
    const r = await vx(root, ['run', 'pack', '--all'])
    expect(r.code).toBe(0)
    expect(r.text).toContain('the ctime of `packages/app/dist/o`, an output of app#lib, moved')
  }, 30_000)

  it("severity 'error' fails a task whose dependency's output changed", async () => {
    const pack = (stability: string): string =>
      `${LIB},
      pack: { dependsOn: ['lib'], exec: { command: 'cat dist/o; sleep 0.1; echo other > dist/o' }, inputs: { files: ['src/**'], stability: ${stability} }, outputs: { files: [] }, cache: true },
      free: { dependsOn: ['lib'], exec: { command: 'cat dist/o; sleep 0.1; echo other > dist/o' }, inputs: { files: ['src/**'], stability: ${stability} } }`
    await project(pack(`{ severity: 'error' }`))
    commit()
    for (const task of ['pack', 'free']) {
      const r = await vx(root, ['run', task, '--all'])
      expect([task, r.code]).toEqual([task, 1])
      expect(r.text).toContain("inputs.stability.severity is 'error', so the task fails")
    }
    await project(pack(`{ severity: 'error', strategy: 'unchecked' }`))
    expect((await vx(root, ['run', 'free', '--all'])).code).toBe(0)
  }, 60_000)

  it('--no-cache warns of no dependency output that only ran again', async () => {
    await project(`${LIB},
      e2e: { dependsOn: ['lib'], exec: { command: 'cat dist/o' }, inputs: { files: ['src/**'] } }`)
    commit()
    expect((await vx(root, ['run', 'e2e', '--all'])).code).toBe(0)
    for (let i = 0; i < 2; i++) {
      const r = await vx(root, ['run', 'e2e', '--all', '--no-cache'])
      expect(r.code).toBe(0)
      expect(lines(r.text)).toEqual([])
    }
  }, 30_000)

  it('a committed output starts from what git holds, cached or not', async () => {
    await project(`
      log: { exec: { command: 'cat src/a >> log' }, inputs: { files: ['src/**'] }, outputs: { files: ['log'] }, cache: true },
      free: { exec: { command: 'cat src/a >> free' }, inputs: { files: ['src/**'] }, outputs: { files: ['free'] } }`)
    await writeFile(path.join(dir, 'log'), 'base\n')
    await writeFile(path.join(dir, 'free'), 'base\n')
    commit()
    const read = (f: string): Promise<string> => readFile(path.join(dir, f), 'utf8')
    for (const args of [[], ['--no-cache'], ['--no-cache']]) {
      expect((await vx(root, ['run', 'log', 'free', '--all', ...args])).code).toBe(0)
      expect([args, await read('log'), await read('free')]).toEqual([
        args,
        'base\none\n',
        'base\none\n',
      ])
    }
    // An edit of the user's own is never written over.
    await writeFile(path.join(dir, 'free'), 'mine\n')
    expect((await vx(root, ['run', 'free', '--all'])).code).toBe(0)
    expect(await read('free')).toBe('mine\none\n')
  }, 60_000)

  it("only a passing hit's output that something shows is read", async () => {
    await project(
      `say: { exec: { command: 'echo said-it' }, inputs: { files: ['src/**'] }, outputs: { files: [] }, cache: true }`,
    )
    commit()
    await vx(root, ['run', 'say', '--all'])
    const said = async (mode: string): Promise<boolean> =>
      (await vx(root, ['run', 'say', '--all', `--output-logs=${mode}`])).text.includes('said-it')
    expect(await said('full')).toBe(true)
    expect(await said('errors-only')).toBe(false)
    // A plugin that listens still hears it.
    const heard = path.join(root, 'heard')
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource([
        pluginSource(
          'org/ear',
          `{ setup(ctx) { ctx.on('onTaskStdout', (_n, c) => process.getBuiltinModule('node:fs').appendFileSync(${JSON.stringify(heard)}, c)) } }`,
        ),
      ]),
    )
    expect(await said('errors-only')).toBe(false)
    expect(existsSync(heard) && (await readFile(heard, 'utf8'))).toBe('said-it\n')
  }, 60_000)
})
