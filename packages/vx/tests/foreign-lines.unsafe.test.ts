// A line another writer sends while the live table is up: a plugin's
// `console.log` and `ui.say`'s `watching …` landed on the table's last row,
// and its next redraw erased them and left the table's top in the scrollback.
// Unsafe: a pty, which macOS's sandbox refuses.

import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { PLUGIN_IMPORT, pluginSource } from './helpers/plugin.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')

let root: string
beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-foreign-lines-' })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** What `args` write on a terminal; stopped once `until` shows. */
async function onTerminal(args: string[], until?: string): Promise<string> {
  let screen = ''
  const decoder = new TextDecoder()
  const seen = Promise.withResolvers<void>()
  const proc = Bun.spawn([process.execPath, BIN, ...args], {
    cwd: root,
    env: { ...process.env, CI: '', GITHUB_ACTIONS: '', NO_COLOR: '1' },
    terminal: {
      cols: 100,
      rows: 40,
      data: (_term, data) => {
        screen += decoder.decode(data, { stream: true })
        if (until !== undefined && screen.includes(until)) seen.resolve()
      },
    },
  })
  if (until !== undefined) {
    await Promise.race([seen.promise, proc.exited])
    // The build is still running: a redraw follows.
    await Bun.sleep(300)
    proc.kill('SIGINT')
  }
  await proc.exited
  proc.terminal?.close()
  return screen
}

/** Each write of `line`: after a line end or an erase, its own line end after it. */
function lines(screen: string, line: string): boolean[] {
  const found: boolean[] = []
  for (let at = screen.indexOf(line); at !== -1; at = screen.indexOf(line, at + 1)) {
    const prior = screen.slice(0, at)
    found.push(
      (at === 0 || ['\n', '\r', '\x1b[J'].some((end) => prior.endsWith(end))) &&
        /^\r?\n/.test(screen.slice(at + line.length)),
    )
  }
  return found
}

it('a plugin that prints from a hook writes whole lines above the table', async () => {
  await addProject(root, 'p', {
    config: `export default { tasks: {
      a: { exec: { command: 'sleep 0.3' } }, b: { exec: { command: 'sleep 0.6' } },
    } }`,
  })
  await Bun.write(
    path.join(root, '.vx/workspace.mjs'),
    `${PLUGIN_IMPORT}export default { plugins: [${pluginSource(
      'prints',
      `{ telemetry: () => ({ onRecord(r) {
        if (r.kind !== 'task.end') return
        console.log('LOGGED'); console.error('ERRORED')
        process.stdout.write('PART'); process.stdout.write('IAL\\n')
        // One letter in two chunks of bytes.
        process.stdout.write(Buffer.from([79, 0xc3])); process.stdout.write(Buffer.from([0xa9, 79, 10]))
      } }) }`,
    )}] }\n`,
  )
  const screen = await onTerminal(['run', 'a', 'b', '--all'])
  expect(lines(screen, 'LOGGED')).toEqual([true, true])
  expect(lines(screen, 'ERRORED')).toEqual([true, true])
  expect(lines(screen, 'PARTIAL')).toEqual([true, true])
  expect(lines(screen, 'OéO')).toEqual([true, true])
}, 30_000)

it('vx watch says it is watching on a line of its own beside a server', async () => {
  await addProject(root, 'p', {
    config: `export default { tasks: {
      dev: { exec: { command: 'echo up; sleep 60', persistent: { readyWhen: 'up' } } },
      build: { dependsOn: ['dev'], exec: { command: 'sleep 1' } },
    } }`,
  })
  const line = 'watching 1 project · 2 tasks'
  expect(lines(await onTerminal(['watch', 'build', '--all'], line), line)).toEqual([true])
}, 30_000)
