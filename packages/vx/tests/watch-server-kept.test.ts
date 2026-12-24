// What a server keeps and loses as `vx watch` takes it from cycle to cycle:
// its output, its slow-start notice and its crash go on being said, and what
// was tested against code it no longer runs is tested again.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { startWatch, until, type Watch } from './helpers/watch-loop.js'
import { BIN } from './helpers/vx.js'

let root = ''
let outside = ''
let watch: Watch | undefined
beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-watch-kept-server-' })
  outside = await mkdtemp(path.join(os.tmpdir(), 'vx-watch-kept-server-marks-'))
})
afterEach(async () => {
  watch?.proc.kill('SIGTERM')
  await watch?.proc.exited
  watch = undefined
  await rm(root, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
})

const source = async (dir: string, text: string): Promise<void> => {
  await Bun.write(path.join(dir, 'src', 'a.txt'), `${text}\n`)
}
const said = (name: string): Promise<string> =>
  readFile(path.join(outside, name), 'utf8').catch(() => '')
/** A project whose `task` notes each source text it built, and is ready to edit. */
const library = async (task: string): Promise<string> => {
  const dir = await addProject(
    root,
    'lib',
    `export default { tasks: { ${task}: { inputs: { files: ['src/**'] }, exec: { command: 'cat src/a.txt >> ${outside}/lib' } } } }`,
  )
  await source(dir, 'one')
  return dir
}
const gated = (after: string): string =>
  `export default { tasks: { dev: { exec: {
    command: 'while [ ! -f ${outside}/gate ]; do sleep 0.05; done; echo READY; ${after}',
    persistent: { readyWhen: 'READY' },
  } } } }`

it('a server no key judges starts again on its edit while another still starts', async () => {
  const api = await addProject(
    root,
    'api',
    `export default { tasks: { serve: { exec: {
      command: 'cat src/a.txt > ${outside}/api; echo READY; exec sleep 1000', persistent: { readyWhen: 'READY' },
    } } } }`,
  )
  await source(api, 'one')
  await addProject(root, 'web', gated('exec sleep 1000').replace('dev:', 'serve:'))
  await addProject(
    root,
    'app',
    `export default { tasks: { e2e: { dependsOn: ['api#serve', 'web#serve'], exec: { command: 'cat ${outside}/api >> ${outside}/e2e' } } } }`,
  )
  watch = startWatch(root, ['--all'], {}, 'e2e')
  const w = watch
  await until(() => w.out().includes('watching '), 'the watching marker')
  await until(async () => (await said('api')) === 'one\n', 'the first api')
  await source(api, 'two')
  await until(() => w.cycles() === 1, 'the cycle on the edit')
  await writeFile(path.join(outside, 'gate'), '')
  await until(async () => (await said('e2e')) !== '', 'the test')
  expect(await said('e2e')).toBe('two\n')
}, 40_000)

it('a failing test runs again on an edit to a server no key judges', async () => {
  const api = await addProject(
    root,
    'api',
    `export default { tasks: { dev: { inputs: { files: [] }, exec: {
      command: 'echo READY; exec sleep 1000', persistent: { readyWhen: 'READY' },
    } } } }`,
  )
  await source(api, 'bad')
  const app = await addProject(
    root,
    'app',
    `export default { tasks: { e2e: { dependsOn: ['api#dev'], inputs: { files: ['src/**'] }, exec: {
      command: 'echo run >> ${outside}/e2e; grep -q good ../api/src/a.txt' } } } }`,
  )
  await source(app, 'test')
  watch = startWatch(root, ['api#dev'], {}, 'app#e2e')
  const w = watch
  await until(() => w.out().includes('watching '), 'the watching marker')
  await until(() => w.out().includes('failed (exit 1)'), 'the failure')
  await source(api, 'good')
  await until(async () => (await said('e2e')) === 'run\nrun\n', 'the second test')
  await until(() => w.out().includes('app#e2e > success'), 'its pass')
}, 40_000)

it('a server handed over still starting shows what it writes once ready', async () => {
  const lib = await library('dev')
  await addProject(root, 'web', gated('echo AT-READY; sleep 0.5; echo LATER; exec sleep 1000'))
  watch = startWatch(root, ['--all'], {}, 'dev')
  const w = watch
  await until(() => w.out().includes('watching '), 'the watching marker')
  await source(lib, 'two')
  await until(async () => (await said('lib')).endsWith('two\n'), 'the edit built')
  await writeFile(path.join(outside, 'gate'), '')
  await until(() => /^(web#dev │ )?LATER$/m.test(w.out()), 'its later output')
  expect(w.out().match(/^(web#dev │ )?AT-READY$/gm)).toHaveLength(1)
}, 40_000)

it('a server handed over still starting is named when it is slow to be ready', async () => {
  const lib = await library('dev')
  await addProject(root, 'web', gated('exec sleep 1000'))
  watch = startWatch(root, ['--all'], { VX_TEST_READY_NOTICE: '4s' }, 'dev')
  const w = watch
  await until(() => w.out().includes('watching '), 'the watching marker')
  await source(lib, 'two')
  await until(async () => (await said('lib')).endsWith('two\n'), 'the edit built')
  expect(w.err()).not.toContain('not ready after')
  await until(() => w.err().includes('web#dev not ready after 4 s'), 'the notice')
}, 40_000)

// Handed on by a cycle that ended before it was ready, it read `aborted`, and
// the lines it wrote then were lost to the frame of its failure.
it('a server handed over still starting is said to be starting, and its failure shows all it wrote', async () => {
  const lib = await library('dev')
  await addProject(
    root,
    'web',
    gated('exec sleep 1000').replace(
      /command: '.*',\n/,
      `command: 'echo EARLY-LINE; while [ ! -f ${outside}/gate ]; do sleep 0.05; done; echo LATE-LINE; exit 3',\n`,
    ),
  )
  watch = startWatch(root, ['--all'], {}, 'dev')
  const w = watch
  await until(() => w.out().includes('watching '), 'the watching marker')
  await source(lib, 'two')
  await until(async () => (await said('lib')).endsWith('two\n'), 'the edit built')
  await until(() => /web#dev starting|starting .*web#dev/.test(w.out()), 'the word')
  expect(w.out()).not.toMatch(/aborted .*web#dev/)
  await writeFile(path.join(outside, 'gate'), '')
  await until(() => /web#dev.*failed/.test(w.out()), 'its failure')
  expect(w.out().match(/^(web#dev │ )?(EARLY|LATE)-LINE$/gm)).toHaveLength(2)
}, 40_000)

it('a kept server that crashes is a failed run of its own', async () => {
  const lib = await library('lint')
  await addProject(
    root,
    'web',
    gated('exec sleep 1000').replace(
      'exec sleep 1000',
      `while [ ! -f ${outside}/crash ]; do sleep 0.05; done; echo BOOM; exit 3`,
    ),
  )
  await writeFile(path.join(outside, 'gate'), '')
  await writeFile(
    path.join(lib, 'vx.config.mjs'),
    `export default { tasks: { lint: { inputs: { files: ['src/**'] }, exec: {
      command: 'cat src/a.txt >> ${outside}/lib; if grep -q crash src/a.txt; then touch ${outside}/crash; sleep 1; fi' } } } }`,
  )
  watch = startWatch(root, ['web#dev'], {}, 'lib#lint')
  const w = watch
  await until(() => w.out().includes('watching '), 'the watching marker')
  await source(lib, 'two')
  await until(async () => (await said('lib')).endsWith('two\n'), 'a cycle that keeps the server')
  await until(() => w.out().split('▸ web#dev running').length >= 3, 'its end')
  await source(lib, 'crash')
  await until(() => w.err().includes('web#dev exited with code 3'), 'the crash')
  const last = (...args: string[]): string =>
    Bun.spawnSync([process.execPath, BIN, 'last', ...args], { cwd: root }).stdout.toString()
  await until(() => last('--log', 'web#dev').includes('BOOM'), 'its output in the history')
  expect(last()).toMatch(/failed .* web#dev/)
}, 40_000)
