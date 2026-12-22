// A config spinning in a loop held vx lock against Ctrl-C and SIGTERM: the
// stop handlers ran on the event loop, which the loop never yielded, so
// only SIGKILL ended it (a CI cancel waited out its grace period).

import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { BIN } from './helpers/vx.js'

let root: string | undefined
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
  root = undefined
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  it(`${signal} ends vx lock while a config spins`, async () => {
    const r = (root = await makeWorkspace({ prefix: 'vx-lock-spin-' }))
    const marker = path.join(r, 'evaluating')
    await addProject(
      r,
      'a',
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')\n` +
        `while (true) {}\n` +
        `export default { tasks: {} }\n`,
    )
    const child = Bun.spawn(['bun', BIN, 'lock'], { cwd: r, stdout: 'pipe', stderr: 'pipe' })
    const until = Date.now() + 15_000
    while (!(await Bun.file(marker).exists()) && Date.now() < until) await Bun.sleep(5)
    child.kill(signal)
    const ended = await Promise.race([
      child.exited.then(() => true),
      Bun.sleep(5_000).then(() => false),
    ])
    if (!ended) child.kill('SIGKILL')
    expect(ended).toBe(true)
    expect(child.signalCode).toBe(signal)
  }, 30_000)
}

// Projects load together, and the last one was blamed whichever hung.
it('a config that never yields among several is never blamed on one of the others', async () => {
  const r = (root = await makeWorkspace({ prefix: 'vx-lock-spin-' }))
  await addProject(r, 'a', `while (true) {}\nexport default { tasks: {} }\n`)
  for (const name of ['b', 'c'])
    await addProject(r, name, `export default { tasks: { t: { exec: { command: 'true' } } } }`)
  const child = Bun.spawn(['bun', BIN, 'lock'], {
    cwd: r,
    env: { ...process.env, NO_COLOR: '1', VX_CONFIG_WORKER_TIMEOUT: '1500ms' },
    stdout: 'ignore',
    stderr: 'pipe',
  })
  const err = (await new Response(child.stderr).text()).replace(/\s+/g, ' ')
  expect(err).toContain('One of the configs below did not finish evaluating within 1500ms')
  expect(err).toContain('packages/a/vx.config')
}, 30_000)

// pid 1 (a container's command) gets no default signal action, so `vx lock`
// waiting on a config took neither Ctrl-C nor `docker stop` until done.
const HANGUP = JSON.stringify(path.join(import.meta.dir, '..', 'src', 'util', 'hangup.ts'))
const asInit = (more: string) =>
  Bun.spawn(
    [
      process.execPath,
      '-e',
      `const { stopAsInit } = await import(${HANGUP}); stopAsInit(1); ${more}; ` +
        `console.log('ready'); setInterval(() => {}, 1000)`,
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  )

it('as pid 1 a stop signal ends vx with its code', async () => {
  const child = asInit('')
  await child.stdout.getReader().read()
  child.kill('SIGTERM')
  // Not the default action's death: the handler's exit, as pid 1 needs.
  expect([await child.exited, child.signalCode]).toEqual([143, null])
})

it("as pid 1 a verb's own stop listener keeps the stop", async () => {
  const child = asInit(`process.on('SIGINT', () => console.log('own'))`)
  const reader = child.stdout.getReader()
  await reader.read()
  child.kill('SIGINT')
  const said = new TextDecoder().decode((await reader.read()).value)
  child.kill('SIGKILL')
  await child.exited
  expect(said).toBe('own\n')
})

const pidNs =
  process.platform === 'linux' &&
  Bun.which('unshare') !== null &&
  Bun.which('pgrep') !== null &&
  Bun.spawnSync(['unshare', '-rfp', '--mount-proc', 'true']).exitCode === 0

it.skipIf(!pidNs)(
  'SIGTERM ends vx lock as pid 1 while a config waits',
  async () => {
    const r = (root = await makeWorkspace({ prefix: 'vx-lock-pid1-' }))
    const marker = path.join(r, 'evaluating')
    await addProject(
      r,
      'a',
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')\n` +
        `await new Promise((r) => setTimeout(r, 20_000))\n` +
        `export default { tasks: {} }\n`,
    )
    const child = Bun.spawn(['unshare', '-rfp', '--mount-proc', 'bun', BIN, 'lock'], {
      cwd: r,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const until = Date.now() + 15_000
    while (!(await Bun.file(marker).exists()) && Date.now() < until) await Bun.sleep(5)
    // unshare -f relays no signal: stop its child, vx as pid 1, as `docker stop` does.
    const init = Number(
      Bun.spawnSync(['pgrep', '-P', String(child.pid)])
        .stdout.toString()
        .trim(),
    )
    process.kill(init, 'SIGTERM')
    const ended = await Promise.race([
      child.exited.then(() => true),
      Bun.sleep(5_000).then(() => false),
    ])
    if (!ended) child.kill('SIGKILL')
    expect(ended).toBe(true)
  },
  30_000,
)
