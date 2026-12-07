// Interactive picker smoke test — the TTY-gated path that CI never
// reaches naturally. IO is injected so no pty is needed.

import { PassThrough } from 'node:stream'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { noTasksDeclared, pickTask } from '../src/cli/select.js'
import { lock } from './helpers/orchestrator.js'
import { packagesSource, PLUGIN_IMPORT, pluginSource } from './helpers/plugin.js'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { noticed } from './helpers/notice.js'

let root: string

/** The picker over the configs as they are now: it reads them from the lock. */
async function pick(...args: Parameters<typeof pickTask>): ReturnType<typeof pickTask> {
  await lock(args[0])
  return pickTask(...args)
}

describe('vx run interactive picker', () => {
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'vx-pick-'))
    await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n')
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'r', private: true }))
    await Bun.write(path.join(root, '.vx/workspace.mjs'), localWorkspaceSource())
    for (const name of ['alpha', 'beta']) {
      const dir = path.join(root, 'packages', name)
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name, version: '0.0.0' }))
      await writeFile(
        path.join(dir, 'vx.config.mjs'),
        `export default { tasks: { build: { exec: { command: 'true' }, description: '${name} build' } } }`,
      )
    }
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  })

  it('refuses an answer that is not a listed number, naming it', async () => {
    let stderr = ''
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += String(chunk)
      return true
    })
    // A word and an out-of-range number are refused the same way, and the
    // answer is named, so a typo is not mistaken for an empty menu.
    for (const answer of ['x', '9']) {
      const input = new PassThrough()
      const output = new PassThrough()
      output.on('data', () => undefined)
      const picking = pick(root, { input, output })
      await Bun.sleep(50)
      input.write(`${answer}\n`)
      expect(await picking).toBeNull()
      expect(stderr).toContain(`invalid selection: ${answer} (type a number from 1 to 2)`)
    }
  })

  it('takes digits only, and names a refused answer escaped', async () => {
    let stderr = ''
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += String(chunk)
      return true
    })
    // `Number` read each of these as 1 or 2 and ran that task.
    for (const [answer, shown] of [
      ['1.0', '1.0'],
      ['0x2', '0x2'],
      ['1e0', '1e0'],
      ['+1', '+1'],
      ['\x1b[2J1', '\\x1b[2J1'],
    ]) {
      const input = new PassThrough()
      const output = new PassThrough()
      output.on('data', () => undefined)
      const picking = pick(root, { input, output })
      await Bun.sleep(50)
      input.write(`${answer}\n`)
      expect(await picking).toBeNull()
      expect(stderr).toContain(`invalid selection: ${shown} (type a number from 1 to 2)`)
    }
  })

  it('pads an id only to line up a description: a bare row ends at its id', async () => {
    // Every row was padded to the longest id, so one id wider than the
    // terminal wrapped every row into a blank second line.
    await writeFile(
      path.join(root, 'packages', 'alpha', 'vx.config.mjs'),
      `export default { tasks: { ['${'x'.repeat(90)}']: { exec: { command: 'true' } } } }`,
    )
    await writeFile(
      path.join(root, 'packages', 'beta', 'vx.config.mjs'),
      "export default { tasks: { build: { exec: { command: 'true' } }, test: { exec: { command: 'true' }, description: 'beta test' } } }",
    )
    const input = new PassThrough()
    const output = new PassThrough()
    let menu = ''
    output.on('data', (c) => (menu += String(c)))
    const picking = pick(root, { input, output })
    while (!menu.includes('Pick a task')) await Bun.sleep(5)
    input.write('\n')
    await picking
    const rows = menu.split('\n').filter((l) => /^ +\d+\. /.test(l))
    expect(rows).toEqual([
      `  1. alpha#${'x'.repeat(90)}`,
      '  2. beta#build',
      `  3. beta#test${' '.repeat(90 + 6 - 'beta#test'.length)}  beta test`,
    ])
  })

  it("escapes a description's line break and escape, as vx show does", async () => {
    // A line break split the row; an escape sequence reached the terminal.
    await writeFile(
      path.join(root, 'packages', 'beta', 'vx.config.mjs'),
      "export default { tasks: { test: { exec: { command: 'true' }, description: 'two\\nlines \\u001b[31mred' } } }",
    )
    const input = new PassThrough()
    const output = new PassThrough()
    let menu = ''
    output.on('data', (c) => (menu += String(c)))
    const picking = pick(root, { input, output })
    while (!menu.includes('Pick a task')) await Bun.sleep(5)
    input.write('\n')
    await picking
    expect(menu).toContain('beta#test    two\\x0alines \\x1b[31mred\n')
  })

  it('says when no project declares a task, instead of an empty menu', async () => {
    for (const name of ['alpha', 'beta']) {
      await writeFile(
        path.join(root, 'packages', name, 'vx.config.mjs'),
        'export default { tasks: {} }\n',
      )
    }
    let stderr = ''
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += String(chunk)
      return true
    })
    const output = new PassThrough()
    output.on('data', () => undefined)
    expect(await pick(root, { input: new PassThrough(), output })).toBeNull()
    expect(stderr).toBe(
      noticed(
        'vx run: no tasks declared in any project. Declare one under `tasks` in a vx.config, then run `vx lock`; or run `pnpm dlx @vzn/vx-migrate` to make them from package.json scripts\n',
      ),
    )
  })

  it('lists tasks and returns the numbered selection', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    let printed = ''
    output.on('data', (c: Buffer) => {
      printed += c.toString()
    })
    const picking = pick(root, { input, output })
    // Give the listing a tick to render, then answer.
    await Bun.sleep(50)
    input.write('2\n')
    const picked = await picking
    expect(picked).toEqual({ project: 'beta', task: 'build', description: 'beta build' })
    expect(printed).toContain('alpha#build')
    expect(printed).toContain('beta#build')
  })

  it('lists a task a `project` plugin gave a config-less package', async () => {
    // The menu is what a run would run: a package with no config file
    // still has tasks when a plugin's `project` stage fills them.
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      `${PLUGIN_IMPORT}export default { plugins: [${packagesSource()}, ${pluginSource(
        'gen',
        `{ project(config, ctx) {
        if (ctx.name === 'gamma') config.tasks.gen = { exec: { command: 'true' }, description: 'from plugin' }
      } }`,
      )}] }\n`,
    )
    const dir = path.join(root, 'packages', 'gamma')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'gamma' }))
    const input = new PassThrough()
    const output = new PassThrough()
    let printed = ''
    output.on('data', (c: Buffer) => {
      printed += c.toString()
    })
    const picking = pick(root, { input, output })
    await Bun.sleep(50)
    input.write('3\n')
    expect(await picking).toEqual({ project: 'gamma', task: 'gen', description: 'from plugin' })
    expect(printed).toContain('gamma#gen')
  })

  // On a terminal, readline reads Ctrl-C and Ctrl-D raw and rejected the
  // pending question with an AbortError, which reached the user as
  // `vx: AbortError: Aborted with Ctrl+C` and a stack (through a pty,
  // 2026-09-27). A TTY output puts readline in terminal mode, as a pty does.
  it('Ctrl-C at the prompt is an interrupt and Ctrl-D picks nothing, neither a stack', async () => {
    let stderr = ''
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += String(chunk)
      return true
    })
    const picked: unknown[] = []
    for (const key of ['\x03', '\x04']) {
      const input = new PassThrough()
      const output = Object.assign(new PassThrough(), { isTTY: true })
      output.on('data', () => undefined)
      const picking = pick(root, { input, output })
      await Bun.sleep(50)
      input.write(key)
      picked.push(await picking)
    }
    expect(picked).toEqual(['interrupted', null])
    expect(stderr).toBe(noticed('vx run: no task picked\n', 'info'))
  })

  // Within a project the menu is sorted, not the config's key order: the
  // numbers a user learns stay put when a config is reordered (E-11's sweep
  // dropped the sort with the suite green).
  it('lines up the descriptions on screen when a name is wide (CJK)', async () => {
    const dir = path.join(root, 'packages', '漢字')
    await mkdir(dir, { recursive: true })
    await writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: '漢字', version: '0.0.0' }),
    )
    await writeFile(
      path.join(dir, 'vx.config.mjs'),
      `export default { tasks: { build: { exec: { command: 'true' }, description: 'wide build' } } }`,
    )
    const input = new PassThrough()
    const output = new PassThrough()
    let printed = ''
    output.on('data', (c: Buffer) => {
      printed += c.toString()
    })
    const picking = pick(root, { input, output })
    await Bun.sleep(50)
    input.write('1\n')
    await picking
    const rows = printed.split('\n').filter((l) => l.includes('#build'))
    expect(rows).toHaveLength(3)
    // Where each description starts, in terminal columns.
    const at = rows.map((l) => Bun.stringWidth(l.slice(0, l.search(/\S+ build$/))))
    expect(new Set(at).size).toBe(1)
  })

  it("lists a project's tasks sorted by name, whatever order the config declares", async () => {
    await writeFile(
      path.join(root, 'packages', 'alpha', 'vx.config.mjs'),
      `export default { tasks: { zed: { exec: { command: 'true' } }, build: { exec: { command: 'true' } } } }`,
    )
    const input = new PassThrough()
    const output = new PassThrough()
    let printed = ''
    output.on('data', (c: Buffer) => {
      printed += c.toString()
    })
    const picking = pick(root, { input, output })
    await Bun.sleep(50)
    input.write('2\n')
    expect(await picking).toEqual({ project: 'alpha', task: 'zed' })
    expect(printed.indexOf('alpha#build')).toBeLessThan(printed.indexOf('alpha#zed'))
  })

  it('lists only the projects a filter selected, and says when they declare no task', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    let printed = ''
    output.on('data', (c: Buffer) => {
      printed += c.toString()
    })
    const picking = pick(root, { input, output }, {}, new Set(['beta']))
    await Bun.sleep(50)
    input.write('1\n')
    expect(await picking).toEqual({ project: 'beta', task: 'build', description: 'beta build' })
    expect(printed.split('\n').filter((l) => l.includes('#'))).toEqual([
      '  1. beta#build  beta build',
    ])

    await writeFile(
      path.join(root, 'packages', 'beta', 'vx.config.mjs'),
      'export default { tasks: {} }\n',
    )
    let stderr = ''
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += String(chunk)
      return true
    })
    expect(await pick(root, { input: new PassThrough(), output }, {}, new Set(['beta']))).toBeNull()
    expect(stderr).toBe(noticed('vx run: no tasks declared in the selected projects (beta)\n'))
  })

  it('rejects an out-of-range selection with null', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const picking = pick(root, { input, output })
    await Bun.sleep(50)
    input.write('99\n')
    expect(await picking).toBeNull()
  })
})

// vx runs any shell command: a workspace with no package.json has no
// scripts for vx-migrate to map, so the refusal names only a vx.config.
describe('noTasksDeclared', () => {
  it('names vx-migrate only when the root has package.json, turbo.json or nx.json', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-no-tasks-'))
    try {
      const bare = noTasksDeclared(dir)
      expect(bare).not.toContain('vx-migrate')
      expect(bare).toContain('Declare one under `tasks` in a vx.config, then run `vx lock`')
      for (const file of ['package.json', 'turbo.json', 'nx.json']) {
        await writeFile(path.join(dir, file), '{}')
        expect(noTasksDeclared(dir)).toContain('npx @vzn/vx-migrate')
        await rm(path.join(dir, file))
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
