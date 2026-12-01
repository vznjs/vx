// `vp run -r build` runs each package's build after its workspace
// dependencies' builds. Cut into bare edges, the order was lost: app#build
// ran beside lib#build and read a lib not yet built.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, expect, it } from 'bun:test'
import { mapViteTaskWorkspace } from '../src/vite-task/vite-task-map.js'

let root: string
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

it('a recursive or filtered run over dependent packages stays a nested run', async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-migrate-vto-'))
  const pkg = async (name: string, json: object) => {
    const dir = path.join(root, 'packages', name)
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'package.json'), JSON.stringify(json))
    return { name, dir, packageJson: json as never, configPath: null }
  }
  const lib = await pkg('lib', { name: 'lib', scripts: { build: 'tsc', gen: 'g' } })
  const app = await pkg('app', {
    name: 'app',
    dependencies: { lib: 'workspace:*' },
    scripts: { build: 'vite build' },
  })
  const tool = await pkg('tool', { name: 'tool', scripts: { gen: 'g' } })
  const ws = {
    name: 'ws',
    dir: root,
    packageJson: {
      name: 'ws',
      scripts: {
        build: 'vp run -r build',
        both: 'vp run --filter app --filter lib build',
        gen: 'vp run -r gen',
      },
    } as never,
    configPath: null,
  }
  await writeFile(path.join(root, 'package.json'), JSON.stringify(ws.packageJson))
  const m = await mapViteTaskWorkspace(root, [lib, app, tool, ws])
  const t = Object.fromEntries(
    m.projects.find((p) => p.name === 'ws')!.tasks.map((x) => [x.name, x]),
  )
  expect({
    build: t['build']!.task,
    both: t['both']!.task,
    gen: t['gen']!.task,
    todos: t['build']!.todos.length,
  }).toEqual({
    build: { exec: { command: 'vp run -r build' } },
    both: { exec: { command: 'vp run --filter app --filter lib build' } },
    // No picked package depends on another: the edges need no order.
    gen: { dependsOn: ['lib#gen', 'tool#gen'] },
    todos: 1,
  })
})

// "Put these flags before the task name. Anything after the task name is
// passed to the task" (viteplus.dev/guide/run): `vp run build -r` runs
// `build` with `-r`, not a recursive run.
it('a flag after the task name is an argument, kept in the command', async () => {
  const dir = path.join(root, 'packages', 'solo')
  await mkdir(dir, { recursive: true })
  const json = {
    name: 'solo',
    scripts: { build: 'tsc', all: 'vp run build -r', v: 'vp run build -v' },
  }
  const m = await mapViteTaskWorkspace(root, [
    { name: 'solo', dir, packageJson: json as never, configPath: null },
  ])
  const t = Object.fromEntries(m.projects[0]!.tasks.map((x) => [x.name, x.task]))
  expect({ all: t['all'], v: t['v'] }).toEqual({
    all: { exec: { command: 'vp run build -r' } },
    v: { exec: { command: 'vp run build -v' } },
  })
})
