// A task keyed on the bytes of a dependency's output (`inputs.tasks` leaves
// the dependency out) keys the ones git ignores too. Its glob listed files
// through git, so `src/*.css` under a `*.css` rule was in no key: an edit of
// the scss ran the generator, and the bundle replayed the old styles.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { unkeyedWriters } from '../src/orchestrator/unkeyed-outputs.js'
import type { TaskNode } from '../src/graph/index.js'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { git } from './helpers/workspace.js'
import { vxSync } from './helpers/vx.js'

const TIMEOUT = 60_000

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-unkeyed-output-'))
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'r', private: true }))
  await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "a"\n')
  await writeLocalWorkspace(root)
  await mkdir(path.join(root, 'a', 'src'), { recursive: true })
  await writeFile(path.join(root, 'a', 'package.json'), JSON.stringify({ name: 'a' }))
  await writeFile(path.join(root, 'a', 'src', 'main.js'), 'main\n')
  await writeFile(path.join(root, 'a', 'in'), 'red\n')
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** `gen` writes from `in`; `bundle` reads `reads` and `dist/o` holds what it saw. */
async function setup(o: {
  ignore: string
  gen: string
  out: string
  reads: string
  sees: string
}): Promise<void> {
  await writeFile(path.join(root, '.gitignore'), `dist\n${o.ignore}\n`)
  await writeFile(
    path.join(root, 'a', 'vx.config.mjs'),
    `export default { tasks: {
       gen: { exec: { command: ${JSON.stringify(o.gen)} },
         inputs: { files: ['in'] }, outputs: { files: ['${o.out}'] }, cache: true },
       bundle: { dependsOn: ['gen'], exec: { command: 'mkdir -p dist && cat ${o.sees} > dist/o' },
         inputs: { files: ['${o.reads}'], tasks: [] }, outputs: { files: ['dist/**'] }, cache: true },
     } }\n`,
  )
  git(root, 'init', '-q')
  git(root, 'add', '-A')
  const lock = vxSync(root, ['lock'])
  expect([lock.code, lock.text]).toEqual([0, lock.text])
}

async function bundled(colour: string): Promise<{ out: string; text: string }> {
  await writeFile(path.join(root, 'a', 'in'), `${colour}\n`)
  const r = vxSync(root, ['run', 'a#bundle'])
  expect([r.code, r.text]).toEqual([0, r.text])
  return { out: await readFile(path.join(root, 'a', 'dist', 'o'), 'utf8'), text: r.text }
}

it(
  'keys an output git ignores by its name, beside the sources',
  async () => {
    await setup({
      ignore: '*.css',
      gen: 'cp in src/app.css',
      out: 'src/*.css',
      reads: 'src/**',
      sees: 'src/main.js src/app.css',
    })
    expect((await bundled('red')).out).toBe('main\nred\n')
    expect((await bundled('blue')).out).toBe('main\nblue\n')
    // Unchanged, and back to a state built before: both are hits.
    expect((await bundled('blue')).text).toContain('2✓')
    const back = await bundled('red')
    expect(back.out).toBe('main\nred\n')
    expect(back.text).toContain('2↓')
  },
  TIMEOUT,
)

it(
  'keys the ignored part of an output git lists the rest of',
  async () => {
    await setup({
      ignore: '*.map',
      gen: 'mkdir -p gen && echo const > gen/a.js && cp in gen/a.js.map',
      out: 'gen/**',
      reads: 'gen/**',
      sees: 'gen/a.js gen/a.js.map',
    })
    expect((await bundled('red')).out).toBe('const\nred\n')
    expect((await bundled('blue')).out).toBe('const\nblue\n')
    expect((await bundled('blue')).text).toContain('2✓')
  },
  TIMEOUT,
)

const node = (id: string, deps: string[], config: object): TaskNode =>
  ({
    id,
    projectName: id.split('#')[0],
    taskName: id.split('#')[1],
    projectDir: `/w/${id.split('#')[0]}`,
    deps,
    config: { exec: { command: 'x' }, cache: true, ...config },
  }) as unknown as TaskNode
const graph = (...nodes: TaskNode[]) => new Map(nodes.map((n) => [n.id, n]))
const found = (nodes: Map<string, TaskNode>) =>
  [...(unkeyedWriters(nodes, '/w') ?? [])].map(([id, w]) => [id, w.map((n) => n.id)])

it('names only an unfolded dependency whose outputs the inputs meet', () => {
  const gen = node('a#gen', [], { inputs: { files: ['in'] }, outputs: { files: ['src/*.css'] } })
  const reads = (files: string[], more: object = {}) =>
    node('a#use', ['a#gen'], { inputs: { files, tasks: [], ...more } })
  expect(found(graph(gen, reads(['src/**'])))).toEqual([['a#use', ['a#gen']]])
  expect(found(graph(gen, reads(['lib/**'])))).toEqual([])
  // Folded: its key moves with the generator's.
  expect(found(graph(gen, node('a#use', ['a#gen'], { inputs: { files: ['src/**'] } })))).toEqual([])
  // No edge: it does not run before.
  expect(
    found(graph(gen, node('a#use', [], { inputs: { files: ['src/**'], tasks: [] } }))),
  ).toEqual([])
  // Two edges down, past a task that folds none.
  const mid = node('a#mid', ['a#gen'], { inputs: { files: [], tasks: [] } })
  const top = node('a#use', ['a#mid'], { inputs: { files: ['src/**'] } })
  expect(found(graph(gen, mid, top))).toEqual([['a#use', ['a#gen']]])
  // Another project, through `workspaceFiles`.
  const far = node('b#use', ['a#gen'], {
    inputs: { files: [], workspaceFiles: ['a/src/**'], tasks: [] },
  })
  expect(found(graph(gen, far))).toEqual([['b#use', ['a#gen']]])
})

it('one task that leaves a dependency out does not compare every task with every other', () => {
  // 3,200 packages that write under a shared root folder: 34 s and 6 GB before
  // any task, `--dry` and cached runs too.
  const nodes = new Map<string, TaskNode>()
  for (let i = 0; i < 2_000; i++) {
    const task = (taskName: string, root: string, deps: string[]): void => {
      const id = `p${i}#${taskName}`
      nodes.set(id, {
        id,
        projectName: `p${i}`,
        taskName,
        projectDir: `/w/packages/p${i}`,
        deps,
        requested: true,
        config: {
          exec: { command: 'x' },
          inputs: { files: ['src/**'], ...(id === 'p7#test' ? { tasks: [] } : {}) },
          outputs: { files: [], workspaceFiles: [`${root}/p${i}/**`] },
          cache: true,
        },
      })
    }
    task('build', 'dist/packages', i === 0 ? [] : [`p${i - 1}#build`])
    task('test', 'coverage/packages', [`p${i}#build`])
  }
  const started = performance.now()
  expect(unkeyedWriters(nodes, '/w')).toBeUndefined()
  // 60 ms; 7 s asking each pair.
  expect(performance.now() - started).toBeLessThan(2_000)
})
