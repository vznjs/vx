// The graph rules (`run.rules`) are checked by `vx lock` and `vx lock
// --check`; a run trusts the lock and checks them no more (owner,
// 2026-10-13), and never writes a lock: with none it refuses (2026-10-14).
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'bun:test'
import { checkGraph, type TaskNode } from '../src/graph/index.js'
import { TIMEOUT } from './helpers/orchestrator-fixture.js'
import { readLockfile, writeLockfile } from '../src/workspace/lockfile.js'
import { BIN, vxSync } from './helpers/vx.js'

const roots: string[] = []

afterAll(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true })
})

// Writes `dist/o`: a task whose declared outputs match nothing is warned of.
const task = (outputs: string[], inputs: string[] = ['src/**']) =>
  `{ exec: { command: 'mkdir -p dist && touch dist/o' }, inputs: { files: ${JSON.stringify(inputs)} }, outputs: { files: ${JSON.stringify(outputs)} }, cache: true }`

/** A git workspace with one project `a` whose tasks are `tasks` (source text). */
async function workspace(tasks: string): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vx-lock-rules-'))
  roots.push(root)
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'r', private: true, workspaces: ['packages/*'] }),
  )
  await Bun.write(path.join(root, '.vx/workspace.mjs'), 'export default {}\n')
  const dir = path.join(root, 'packages', 'a')
  await mkdir(path.join(dir, 'src'), { recursive: true })
  await writeFile(path.join(dir, 'src', 'x'), 'x')
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'a' }))
  await writeFile(path.join(dir, 'vx.config.mjs'), `export default { tasks: ${tasks} }\n`)
  Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
  Bun.spawnSync({ cmd: ['git', 'add', '-A'], cwd: root })
  Bun.spawnSync({
    cmd: ['git', '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'i'],
    cwd: root,
  })
  return root
}

const vx = (root: string, args: string[], env: Record<string, string | undefined> = {}) =>
  vxSync(root, args, { bin: BIN, env: { VX_LOCK_REVIEW_FILES: 'false', ...env } })

const OVERLAP = `{ a: ${task(['dist/**'])}, b: ${task(['dist/**'])} }`

describe('vx lock checks the graph rules', () => {
  it(
    'two tasks writing the same output: the lock is refused and not written',
    async () => {
      const root = await workspace(OVERLAP)
      const r = vx(root, ['lock'])
      expect({
        code: r.code,
        said: r.err.includes('lock not written') && r.err.includes('both write'),
        written: existsSync(path.join(root, '.vx/projects.lock')),
      }).toEqual({ code: 1, said: true, written: false })
    },
    TIMEOUT,
  )

  it(
    '--check reports a rule the configs now break',
    async () => {
      const root = await workspace(`{ a: ${task(['dist/**'])} }`)
      expect(vx(root, ['lock']).code).toBe(0)
      await writeFile(
        path.join(root, 'packages/a/vx.config.mjs'),
        `export default { tasks: ${OVERLAP} }\n`,
      )
      const r = vx(root, ['lock', '--check'])
      expect({ code: r.code, said: r.err.includes('both declare the output') }).toEqual({
        code: 1,
        said: true,
      })
    },
    TIMEOUT,
  )
})

describe('a run', () => {
  it(
    'with no lock refuses and writes none, under CI or not',
    async () => {
      const root = await workspace(`{ a: ${task(['dist/**'])} }`)
      const lockFile = path.join(root, '.vx/projects.lock')
      for (const CI of ['', '1']) {
        const r = vx(root, ['run', 'a', '--all'], { CI })
        expect({ code: r.code, err: r.err, written: existsSync(lockFile) }).toEqual({
          code: 1,
          err: '✗ vx run  no lock: run `vx lock`\n',
          written: false,
        })
      }
    },
    TIMEOUT,
  )

  it(
    'checks no rule: a lock holding an output overlap runs',
    async () => {
      const root = await workspace(`{ a: ${task(['dist/**'])} }`)
      expect(vx(root, ['lock']).code).toBe(0)
      // What `vx lock` would refuse, edited into the lock by hand.
      const lock = (await readLockfile(root))!
      const tasks = lock.projects['packages/a']!.config!.tasks!
      tasks['b'] = tasks['a']!
      await writeLockfile(root, lock)
      // The config says it too: a run evaluates a config with no stamp beside
      // the lock, and refuses one that differs from it.
      await writeFile(
        path.join(root, 'packages', 'a', 'vx.config.mjs'),
        `export default { tasks: { a: ${task(['dist/**'])}, b: ${task(['dist/**'])} } }\n`,
      )
      // One run each: run together, the two raced on dist/o, and a's save
      // saw b's clean (`changed while it was saved`), which is no rule's.
      for (const t of ['a', 'b']) {
        const r = vx(root, ['run', t, '--all'])
        expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: '' })
      }
    },
    TIMEOUT,
  )
})

describe('checkGraph under a lock', () => {
  const node = (id: string, outputs: string[], inputs: string[], deps: string[] = []) =>
    ({
      id,
      projectName: 'a',
      taskName: id.split('#')[1]!,
      projectDir: '/ws/a',
      deps,
      requested: true,
      config: {
        exec: { command: 'true' },
        inputs: { files: inputs },
        outputs: { files: outputs },
        cache: true,
      },
    }) as unknown as TaskNode
  const graph = (...nodes: TaskNode[]) => new Map(nodes.map((n) => [n.id, n]))

  it('skips the rules the lock checked: an output overlap and an input that reads another output', () => {
    const overlap = () =>
      graph(node('a#x', ['dist/**'], ['src/**']), node('a#y', ['dist/**'], ['src/**']))
    expect(() => checkGraph(overlap(), '/ws')).toThrow('both declare the output')
    expect(() => checkGraph(overlap(), '/ws', { locked: true })).not.toThrow()
    const reads = () =>
      graph(node('a#x', ['gen/**'], ['src/**']), node('a#y', ['out/**'], ['gen/**']))
    expect(() => checkGraph(reads(), '/ws')).toThrow()
    expect(() => checkGraph(reads(), '/ws', { locked: true })).not.toThrow()
  })

  it('still marks shared outputs when exclusiveOutputs is off', () => {
    const nodes = graph(
      node('a#x', ['dist/**'], ['src/**']),
      node('a#y', ['dist/**'], ['src/**'], ['a#x']),
    )
    checkGraph(nodes, '/ws', { locked: true, exclusiveOutputs: false })
    expect([...nodes.values()].map((n) => n.sharesOutputs)).toEqual(['first', 'after'])
  })
})
