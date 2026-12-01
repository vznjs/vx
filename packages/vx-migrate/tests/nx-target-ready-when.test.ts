// Nx 24 holds a task that waits for a continuous target until the target's
// `readyWhen` passes. nx() read no `readyWhen`, so the target was ready on
// spawn and an e2e task started against a server still building.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { mapNxWorkspace, parseNxGraph } from '../src/nx/nx-map.js'

const serve = (readyWhen: unknown, continuous = true) => ({
  command: 'serve',
  continuous,
  readyWhen,
})

async function mapped(targets: Record<string, unknown>) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vx-nx-ready-when-'))
  try {
    await writeFile(path.join(root, 'package.json'), '{"name":"root","private":true}')
    const graph = {
      nodes: { a: { name: 'a', data: { root: 'apps/a', targets } } },
      dependencies: {},
    }
    const out = await mapNxWorkspace(
      root,
      [{ name: 'a', dir: path.join(root, 'apps/a'), packageJson: { name: 'a' }, configPath: null }],
      parseNxGraph(JSON.stringify(graph), 'g'),
      { cacheable: new Set(), migration: true },
    )
    return Object.fromEntries(
      out.projects[0]!.tasks.map((t) => {
        const exec = (t.task as { exec: { command: string; persistent?: unknown } }).exec
        return [t.name, { command: exec.command, persistent: exec.persistent, todos: t.todos }]
      }),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

describe("a continuous target's readyWhen", () => {
  it('maps logMatches to the pattern its waiters start on', async () => {
    const t = await mapped({
      one: serve({ logMatches: 'Listening at http://localhost:3333 (x)' }),
      many: serve({ logMatches: ['api up', 'web up'] }),
      off: serve(null),
      done: serve({ logMatches: 'up' }, false),
    })
    // Nx runs a command from the workspace root.
    expect(t['one']).toMatchObject({
      command: 'cd ../.. && serve',
      persistent: { readyWhen: 'Listening at http://localhost:3333 \\(x\\)' },
      todos: [],
    })
    expect(t['many']).toMatchObject({
      command: "nx-env --ready-when 'api up' --ready-when 'web up' -- 'cd ../.. && serve'",
      persistent: { readyWhen: '^nx-env: ready$' },
    })
    expect(t['off']).toMatchObject({ persistent: {}, todos: [] })
    // Nx checks only a continuous target.
    expect(t['done']).toMatchObject({ persistent: undefined, todos: [] })
  })

  it('reports a check vx has no twin for, and none for a port Nx does not probe', async () => {
    const t = await mapped({
      url: serve({ url: 'http://localhost:4200' }),
      auto: serve({ port: 'auto' }),
      token: serve({ logMatches: 'on {options.port}' }),
    })
    expect(t['url']!.persistent).toEqual({})
    expect(t['url']!.todos).toEqual([
      'readyWhen.url: vx has no such check — the task is ready once it starts, so a task waiting for it may start too soon; set exec.persistent.readyWhen to a line it prints once ready',
    ])
    expect(t['auto']!.todos).toEqual([])
    expect(t['token']!.todos).toEqual([
      'readyWhen.logMatches "on {options.port}": vx matches one output line, with no placeholder filled — the task is ready once it starts; set exec.persistent.readyWhen',
    ])
  })
})
