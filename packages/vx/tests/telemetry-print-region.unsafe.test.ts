// A telemetry sink that prints its summary (the `runLine()` plugin on the
// site's Write a plugin page) wrote onto the live region's last row, and
// the region's next draw moved the cursor up over it: on a terminal the line
// was glued to `time … min 189ms` and then erased. The sinks hear the summary
// with the region held down. Unsafe: a pty, which macOS's sandbox refuses
// (terminal.unsafe.test.ts).
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { PLUGIN_IMPORT, pluginSource } from './helpers/plugin.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')

let root: string
beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-telemetry-print-' })
  await addProject(root, 'p', {
    config: `export default { tasks: { b: { exec: { command: 'sleep 0.3' } } } }`,
  })
  await Bun.write(
    path.join(root, '.vx/workspace.mjs'),
    `${PLUGIN_IMPORT}export default { plugins: [${pluginSource(
      'run-line',
      `{ telemetry: () => ({ onRunSummary: (s) => console.log('SINK ' + s.taskCount + ' tasks') }) }`,
    )}] }\n`,
  )
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

it('a sink that prints its summary starts on a clean line', async () => {
  let screen = ''
  const proc = Bun.spawn([process.execPath, BIN, 'run', 'b', '--all'], {
    cwd: root,
    env: { ...process.env, CI: '', GITHUB_ACTIONS: '', NO_COLOR: '1' },
    terminal: {
      cols: 100,
      rows: 40,
      data: (_term, data) => {
        screen += new TextDecoder().decode(data)
      },
    },
  })
  expect(await proc.exited).toBe(0)
  proc.terminal?.close()
  const at = screen.indexOf('SINK 1 tasks')
  expect(at).toBeGreaterThan(0)
  // The region was drawn, so the line had one to land on.
  expect(screen.slice(0, at)).toContain('p#b')
  const prior = screen.slice(0, at)
  expect(prior.endsWith('\n') || prior.endsWith('\r') || prior.endsWith('\x1b[J')).toBe(true)
}, 30_000)
