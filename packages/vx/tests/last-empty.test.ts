// `vx last` before any run, and past only green ones. Before the first run
// every form says nothing has run: `--failed` said "no recorded run
// failed" and a run id pointed at a `--list` that lists nothing. Past
// green runs, `--list --failed` said "no recorded runs" with runs listed
// one flag away.

import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, beforeAll, expect, it } from 'bun:test'
import { makeWorkspace } from './helpers/workspace.js'
import { noticed } from './helpers/notice.js'

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')
const NONE = '› vx last  no runs yet\n\n  fix  vx run\n'

let root = ''
beforeAll(async () => {
  root = await makeWorkspace({ prefix: 'vx-last-empty-' })
  await mkdir(path.join(root, 'packages', 'a'), { recursive: true })
  await writeFile(path.join(root, 'packages', 'a', 'package.json'), '{"name":"a"}')
  await writeFile(
    path.join(root, 'packages', 'a', 'vx.config.mjs'),
    "export default { tasks: { build: { exec: { command: 'true' } } } }\n",
  )
})
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

const vx = (...args: string[]): [number | null, string, string] => {
  const p = Bun.spawnSync({ cmd: [process.execPath, BIN, ...args], cwd: root })
  return [p.exitCode, p.stdout.toString(), p.stderr.toString()]
}

it('before any run, every form says nothing has run', () => {
  expect([
    vx('last'),
    vx('last', '--failed'),
    vx('last', '0199'),
    vx('last', '--stats'),
    vx('last', '--stats', 'packages/a#build'),
    vx('last', '--log', 'build'),
    vx('last', '--log', 'packages/a#build'),
    vx('last', '--list'),
    vx('last', '--list', '--failed'),
  ]).toEqual([
    [1, '', NONE],
    [1, '', NONE],
    [1, '', NONE],
    [1, '', NONE],
    [1, '', NONE],
    [1, '', NONE],
    [1, '', NONE],
    [0, '› vx last  no runs yet\n', ''],
    [0, '› vx last  no runs yet\n', ''],
  ])
}, 30_000)

it('before any run, --stats --format json is the no-history refusal', () => {
  // `{"stats":[]}`, exit 0: `vx last --stats` said nothing ran by succeeding.
  const [code, out] = vx('last', '--stats', '--format', 'json')
  expect([code, (JSON.parse(out) as { error?: { code: string } }).error?.code]).toEqual([
    1,
    'VX_E_NO_HISTORY',
  ])
}, 30_000)

it('past a green run, --list --failed says none failed', () => {
  expect(vx('run', 'build', '--all')[0]).toBe(0)
  expect(vx('last', '--list', '--failed')).toEqual([0, '› vx last  no failed runs\n', ''])
}, 30_000)

it('past a green run, --failed says none failed; an unknown run is named', () => {
  expect([vx('last', '--failed'), vx('last', '0199')]).toEqual([
    [1, '', '› vx last  no failed runs\n\n  fix  vx last\n'],
    [1, '', noticed('vx last: no recorded run 0199 (vx last --list shows recent runs)\n')],
  ])
}, 30_000)

it('a task id where a run id goes names the forms that take a task', () => {
  expect(vx('last', 'packages/a#build')).toEqual([
    1,
    '',
    noticed(
      'vx last: packages/a#build is a task, not a run id — `vx last --log packages/a#build` prints its output, `vx last --stats packages/a#build` its durations\n',
    ),
  ])
}, 30_000)
