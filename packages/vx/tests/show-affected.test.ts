// `vx show <task> --affected` lists the projects whose task `vx run <task>
// --affected` keeps: a change reaches another project only along a task
// edge (2026-10-04), so a package dependent with no edge to the
// changed project's task is not listed (X-147).
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { lock } from './helpers/orchestrator.js'
import { writeEdges } from './helpers/plugin.js'
import { git } from './helpers/workspace.js'
import { vxSync } from './helpers/vx.js'

const roots: string[] = []

const vx = (root: string, ...args: string[]) => vxSync(root, args)

function shown(root: string, ...args: string[]): string[] {
  const r = vx(root, 'show', ...args, '--format', 'json')
  if (r.code !== 0) throw new Error(`vx show ${args.join(' ')}: ${r.err}`)
  return (JSON.parse(r.out) as { name: string }[]).map((p) => p.name)
}

/** The project of each task `vx run <task> --affected --dry --format json` plans. */
function planned(root: string, task: string): string[] {
  const r = vx(root, 'run', task, '--affected=HEAD', '--dry', '--format', 'json')
  if (r.code !== 0) throw new Error(`vx run --dry: ${r.err}`)
  const plan = JSON.parse(r.out) as { tasks: { id: string }[] }
  return plan.tasks
    .map((t) => t.id)
    .filter((id) => id.endsWith(`#${task}`))
    .map((id) => id.slice(0, id.indexOf('#')))
    .sort()
}

// y depends on x (an `edges()` plugin); each declares `test` reading
// `*.txt` (a task with no inputs is affected by any change); x changes.
async function fixture(yTest: string): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vx-show-affected-'))
  roots.push(root)
  const write = async (rel: string, content: string): Promise<void> => {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await writeFile(path.join(root, rel), content)
  }
  await write('package.json', JSON.stringify({ name: 'r', private: true, workspaces: ['pkgs/*'] }))
  await writeEdges(root, { y: ['x'] })
  await write('pkgs/x/package.json', JSON.stringify({ name: 'x' }))
  await write(
    'pkgs/x/vx.config.mjs',
    `export default { tasks: { test: { exec: { command: 'echo t' }, inputs: { files: ['*.txt'] } } } }\n`,
  )
  await write('pkgs/y/package.json', JSON.stringify({ name: 'y' }))
  await write('pkgs/y/vx.config.mjs', `export default { tasks: { test: ${yTest} } }\n`)
  git(root, 'init', '-q')
  await lock(root)
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'init')
  await write('pkgs/x/f.txt', 'q\n')
  return root
}

let noEdge: string
let edge: string

beforeAll(async () => {
  noEdge = await fixture(`{ exec: { command: 'echo t' }, inputs: { files: ['*.txt'] } }`)
  edge = await fixture(
    `{ dependsOn: ['^test'], exec: { command: 'echo t' }, inputs: { files: ['*.txt'] } }`,
  )
})

afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })))
})

describe('vx show <task> --affected', () => {
  it('lists only the projects whose task the run keeps: no task edge, no y', () => {
    expect([shown(noEdge, 'test', '--affected=HEAD'), planned(noEdge, 'test')]).toEqual([
      ['x'],
      ['x'],
    ])
  })

  it('a ^test edge makes the dependent affected, in the list and the run alike', () => {
    expect([shown(edge, 'test', '--affected=HEAD'), planned(edge, 'test')]).toEqual([
      ['x', 'y'],
      ['x', 'y'],
    ])
  })

  // A project is listed when one of its tasks is affected (M, 2026-11-25),
  // never for being a package dependent of a changed one.
  it('with no task, lists the projects one of whose tasks the run keeps', () => {
    expect([shown(noEdge, '--affected=HEAD'), shown(edge, '--affected=HEAD')]).toEqual([
      ['x'],
      ['x', 'y'],
    ])
  })

  // A workspace config edit no plugin keys on reaches no task: the list
  // named every project while `vx run <task> --affected` ran nothing.
  it('with no task, lists nothing for a workspace config edit no plugin keys on', async () => {
    const root = await fixture(`{ exec: { command: 'echo t' }, inputs: { files: ['*.txt'] } }`)
    await rm(path.join(root, 'pkgs/x/f.txt'))
    await writeFile(path.join(root, '.vx/workspace.mjs'), '// edited\n', { flag: 'a' })
    expect([shown(root, '--affected=HEAD'), planned(root, 'test')]).toEqual([[], []])
  })

  // Another runner's affected set depended on the directory it ran from.
  it('answers the same from a project directory below the root as from the root', async () => {
    const below = path.join(edge, 'pkgs', 'y', 'sub')
    await mkdir(below, { recursive: true })
    const all = (cwd: string) => {
      const r = vx(cwd, 'run', 'test', '--all', '--affected=HEAD', '--dry', '--format', 'json')
      if (r.code !== 0) throw new Error(`vx run --dry: ${r.err}`)
      return (JSON.parse(r.out) as { tasks: { id: string }[] }).tasks.map((t) => t.id).sort()
    }
    expect([shown(below, '--affected=HEAD'), all(below)]).toEqual([
      ['x', 'y'],
      ['x#test', 'y#test'],
    ])
    expect(all(edge)).toEqual(['x#test', 'y#test'])
  })

  // `vx show` takes no --all: the run's way out named a flag show refuses.
  it('on the base branch, names the way out show has', () => {
    const r = vx(noEdge, 'show', '--affected')
    expect(r.code).toBe(1)
    expect(r.err).toContain(
      '--affected has no default on the base branch (master): drop --affected to list them all, or name the last good commit, --affected=<sha>',
    )
  })

  // An empty list printed nothing at all, exit 0: no sign the change
  // reached no project's task.
  it('says so when the change reaches no project declaring the task', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'vx-show-affected-none-'))
    roots.push(root)
    const write = async (rel: string, content: string): Promise<void> => {
      await mkdir(path.dirname(path.join(root, rel)), { recursive: true })
      await writeFile(path.join(root, rel), content)
    }
    await write(
      'package.json',
      JSON.stringify({ name: 'r', private: true, workspaces: ['pkgs/*'] }),
    )
    await writeEdges(root, {})
    await write('pkgs/x/package.json', JSON.stringify({ name: 'x' }))
    await write(
      'pkgs/x/vx.config.mjs',
      `export default { tasks: { test: { exec: { command: 'echo t' }, inputs: { files: ['*.txt'] } } } }\n`,
    )
    await write('pkgs/z/package.json', JSON.stringify({ name: 'z' }))
    await write(
      'pkgs/z/vx.config.mjs',
      `export default { tasks: { lint: { exec: { command: 'echo l' }, inputs: { files: ['*.txt'] } } } }\n`,
    )
    git(root, 'init', '-q')
    await lock(root)
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'init')
    await write('pkgs/z/f.txt', 'q\n')
    const r = vx(root, 'show', 'test', '--affected=HEAD')
    expect([r.code, r.out]).toEqual([0, ''])
    expect(r.err).toContain("no affected project's test runs (1 declares it)")
  })
})
