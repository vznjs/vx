// Each save looked at every output file of every dependency: 1,000 builds
// behind one group over 1,000 packages looked at 20 million files (48 s of a
// 4 s run). Past a number of looks the rest of a run's saves share one, and an
// entry built over an output that moved goes there.

import * as fs from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test'
import type { Logger } from '../src/report/index.js'
import { run } from './helpers/orchestrator.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'
import { warnOnMove } from './helpers/warn-on-move.js'

warnOnMove()

const FILES = 2_000
const APPS = 30

let root: string
let marks: string
let status: string[]
const log: Logger = {
  status: (line) => status.push(line),
  taskStdout: () => {},
  taskStderr: () => {},
  taskComplete: () => {},
}

beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-output-looks-' })
  marks = await mkdtemp(path.join(os.tmpdir(), 'vx-output-looks-marks-'))
  status = []
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  await rm(marks, { recursive: true, force: true })
})

/** `lib` writes many files; each `app` reads one of them, the `late` one once told to. */
async function workspace(): Promise<{ lib: string; late: string }> {
  const lib = await addProject(root, 'lib', {
    config: `export default { tasks: { build: {
      exec: { command: 'mkdir -p dist && cd dist && seq ${FILES} | xargs touch && cat ../src/a > o' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
    } } }`,
    files: { 'src/a': 'A\n' },
  })
  const app = (command: string, deps: string): string => `export default { tasks: { build: {
    exec: { command: '${command}mkdir -p dist && cat ../lib/dist/o > dist/o' },
    dependsOn: [${deps}], inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true,
  } } }`
  const apps = Array.from({ length: APPS }, (_, i) => `app${i}`)
  for (const name of apps)
    await addProject(root, name, { config: app('', `'lib#build'`), files: { 'src/a': 'x\n' } })
  const late = await addProject(root, 'late', {
    config: app(
      `touch ${marks}/started && while [ ! -f ${marks}/go ]; do sleep 0.01; done && `,
      ['lib', ...apps].map((n) => `'${n}#build'`).join(', '),
    ),
    files: { 'src/a': 'x\n' },
  })
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
  return { lib, late }
}

it('many saves over one dependency share a look at its outputs', async () => {
  const { lib } = await workspace()
  await writeFile(path.join(marks, 'go'), '')
  const dist = path.join(lib, 'dist') + path.sep
  const real = fs.lstatSync
  let looks = 0
  const spy = spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike, o?: fs.StatOptions) => {
    if (String(p).startsWith(dist)) looks++
    return real(p, o as never)
  }) as typeof fs.lstatSync)
  try {
    expect((await run({ cwd: root, tasks: ['build'], log })).ok).toBe(true)
  } finally {
    spy.mockRestore()
  }
  // One a save was 62,000.
  expect(looks).toBeGreaterThan(FILES)
  expect(looks).toBeLessThan(40_000)
}, 60_000)

it('an output rewritten under a save that shares the look leaves it unsaved', async () => {
  const { lib, late } = await workspace()
  const running = run({ cwd: root, tasks: ['build'], log })
  while (!fs.existsSync(path.join(marks, 'started'))) await Bun.sleep(5)
  await writeFile(path.join(lib, 'dist/o'), 'STRAY\n')
  await writeFile(path.join(marks, 'go'), '')
  expect((await running).ok).toBe(true)
  expect(await readFile(path.join(late, 'dist/o'), 'utf8')).toBe('STRAY\n')
  expect(status.filter((l) => l.includes('changed after lib#build left it')).length).toBe(1)

  expect((await run({ cwd: root, tasks: ['build'], log })).ok).toBe(true)
  expect(await readFile(path.join(lib, 'dist/o'), 'utf8')).toBe('A\n')
  expect(await readFile(path.join(late, 'dist/o'), 'utf8')).toBe('A\n')
}, 60_000)
