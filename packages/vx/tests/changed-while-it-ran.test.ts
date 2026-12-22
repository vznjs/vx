// What a run says and does when a file under a task moved while it ran: the
// line names what moved and who moved it, or the advice cannot work.
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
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

  it("a hard link to a dependency's output is named as one", async () => {
    await project(`${LIB},
      pack: { dependsOn: ['lib'], exec: { command: 'sleep 0.1; rm -rf out; mkdir out && ln dist/o out/o' }, inputs: { files: ['src/**'] }, outputs: { files: ['out/**'] }, cache: true }`)
    commit()
    const r = await vx(root, ['run', 'pack', '--all'])
    expect(r.code).toBe(0)
    expect(r.text).toContain('the ctime of `packages/app/dist/o`, an output of app#lib, moved')
    expect(r.text).toContain('if the task hard-links it, copy it instead')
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
