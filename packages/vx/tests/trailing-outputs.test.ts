// A task another machine ran is done once it ran there: its files come to
// this machine meanwhile (`download: 'trailing'`), its dependants there start
// at once, and the run ends only with every file here. Asked only of a task
// nothing on this machine reads before then (`trailable`).
import { existsSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import type { TaskNode } from '../src/graph/index.js'
import { trailable, TrailingOutputs } from '../src/orchestrator/trailing-outputs.js'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { pluginSource } from './helpers/plugin.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const node = (id: string, deps: string[], config: object): [string, TaskNode] => [
  id,
  { id, deps, config } as unknown as TaskNode,
]
const cmd = { exec: { command: 'x' } }

describe('trailable', () => {
  const all = () => true
  const none = () => false
  it('is an uncached task on another machine whose dependants read nothing here', () => {
    const nodes = new Map([
      node('make', [], cmd),
      node('use', ['make'], cmd),
      node('group', ['use'], {}),
    ])
    expect([...trailable(nodes, none, all)].sort()).toEqual(['make', 'use'])
  })
  it('is no server or task placed here, and a cached task as an uncached one', () => {
    const nodes = new Map([
      node('cached', [], { ...cmd, cache: true }),
      node('server', [], { exec: { command: 'x', persistent: {} } }),
      node('here', [], cmd),
    ])
    expect([...trailable(nodes, none, (id) => id !== 'here')]).toEqual(['cached'])
  })
  it('is no task with a dependant, however far, that runs here', () => {
    const nodes = new Map([
      node('make', [], cmd),
      node('mid', ['make'], cmd),
      node('here', ['mid'], cmd),
    ])
    expect([...trailable(nodes, none, (id) => id !== 'here')]).toEqual([])
  })
  // Released early, the dependant wrote into `make`'s folder before `make`'s
  // save took it from this disk: the entry held the dependant's files.
  it('is no task a dependant adds to (exclusiveOutputs: false)', () => {
    const nodes = new Map([node('make', [], cmd), node('use', ['make'], cmd)])
    nodes.get('make')!.outputsAddedToBy = ['dist/**']
    nodes.get('use')!.addsToOutputsOf = ['make']
    expect([...trailable(nodes, none, all)]).toEqual(['use'])
  })
  it('is no task with a dependant whose key is still to be taken from files', () => {
    const keyed = { ...cmd, inputs: { files: ['src/**'] } }
    const nodes = new Map([node('make', [], cmd), node('use', ['make'], keyed)])
    expect([...trailable(nodes, none, all)]).toEqual(['use'])
    // Its key already taken: nothing of it reads this disk after `make`.
    expect([...trailable(nodes, (id) => id === 'use', all)].sort()).toEqual(['make', 'use'])
  })
})

describe('TrailingOutputs', () => {
  it('settles once each is here, and names the lost', async () => {
    const t = new TrailingOutputs()
    let here = false
    t.add(
      'a',
      Bun.sleep(20).then(() => void (here = true)),
    )
    t.add('b', Promise.reject(new Error('gone')))
    await t.settle()
    expect([here, t.lost]).toEqual([true, [{ id: 'b', message: 'gone' }]])
  })
})

for (const mode of ['trails', 'local dependant', 'lost'] as const) {
  it(
    {
      trails:
        'a dependant on another machine starts before the files are here, and the run waits for them',
      'local dependant':
        'CONTROL: with a dependant that runs here, the task is asked for its files first',
      lost: 'files that never come fail the run',
    }[mode],
    async () => {
      const root = await makeWorkspace({ prefix: 'vx-trailing-' })
      const said = path.join(root, 'said.log')
      try {
        const far = `{ executor() { return {
  name: 'far',
  capabilities: { remote: true },
  execute: async (req) => {
    const { appendFileSync, writeFileSync } = await import('node:fs')
    appendFileSync(${JSON.stringify(said)}, req.taskId + ' ' + (req.download ?? 'eager') + '\\n')
    const done = { exitCode: 0, durationMs: 1, stdout: '', stderr: '', violations: [] }
    if (!req.taskId.endsWith('#make')) return done
    const land = () => {
      writeFileSync(req.cwd + '/made.txt', 'M')
      appendFileSync(${JSON.stringify(said)}, 'landed\\n')
    }
    if (req.download !== 'trailing') return land(), done
    const landed = new Promise((ok, no) =>
      setTimeout(() => (${mode === 'lost'} ? no(new Error('the download failed')) : (land(), ok())), 300),
    )
    return { ...done, outputs: { kind: 'trailing', landed } }
  },
} } }`
        await Bun.write(
          path.join(root, '.vx/workspace.mjs'),
          localWorkspaceSource([pluginSource('org/far', far)]),
        )
        await addProject(root, 'tools', {
          config: `export default { tasks: { make: { exec: { command: 'true' } } } }`,
        })
        const here = mode === 'local dependant' ? `, remote: false` : ''
        await addProject(root, 'app', {
          config: `export default { tasks: { use: { exec: { command: 'true'${here} }, dependsOn: ['tools#make'] } } }`,
        })
        const p = Bun.spawnSync({
          cmd: [
            process.execPath,
            path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts'),
            'run',
            'use',
            '--all',
          ],
          cwd: root,
          stdout: 'pipe',
          stderr: 'pipe',
          env: { ...process.env, NO_COLOR: '1', CI: '' },
        })
        const out = p.stdout.toString() + p.stderr.toString()
        const lines = readFileSync(said, 'utf8').trim().split('\n')
        const made = existsSync(path.join(root, 'packages/tools/made.txt'))
        if (mode === 'trails') {
          expect([p.exitCode, out]).toEqual([0, expect.any(String)])
          expect([lines, made]).toEqual([
            ['tools#make trailing', 'app#use trailing', 'landed'],
            true,
          ])
        } else if (mode === 'local dependant') {
          expect([p.exitCode, out]).toEqual([0, expect.any(String)])
          expect(lines).toEqual(['tools#make eager', 'landed'])
        } else {
          expect([p.exitCode, lines]).toEqual([1, ['tools#make trailing', 'app#use trailing']])
          expect(out).toContain(
            'tools#make ran, and its files did not come back to this machine: the download failed',
          )
        }
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    30_000,
  )
}

for (const mode of ['saved', 'lost'] as const) {
  it(
    {
      saved:
        'a cached task is done before its files are here, and saved from this disk once they are',
      lost: 'a cached task whose files never come saves nothing',
    }[mode],
    async () => {
      const root = await makeWorkspace({ prefix: 'vx-trailing-cached-' })
      const said = path.join(root, 'said.log')
      try {
        const far = `{ executor() { return {
  name: 'far',
  capabilities: { remote: true },
  execute: async (req) => {
    const { appendFileSync, writeFileSync } = await import('node:fs')
    appendFileSync(${JSON.stringify(said)}, req.taskId + ' ' + (req.download ?? 'eager') + '\\n')
    const done = { exitCode: 0, durationMs: 1, stdout: '', stderr: '', violations: [] }
    if (!req.taskId.endsWith('#make') || req.download !== 'trailing') return done
    const landed = new Promise((ok, no) =>
      setTimeout(() => {
        if (${mode === 'lost'}) return no(new Error('the download failed'))
        writeFileSync(req.cwd + '/made.txt', 'M')
        appendFileSync(${JSON.stringify(said)}, 'landed\\n')
        ok()
      }, 300),
    )
    return { ...done, outputs: { kind: 'trailing', landed } }
  },
} } }`
        await Bun.write(
          path.join(root, '.vx/workspace.mjs'),
          localWorkspaceSource([pluginSource('org/far', far)]),
        )
        await addProject(root, 'tools', {
          config: `export default { tasks: { make: { exec: { command: 'true' }, cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['made.txt'] } } } }`,
          files: { 'src/a.txt': 'a' },
        })
        await addProject(root, 'app', {
          config: `export default { tasks: { use: { exec: { command: 'true' }, dependsOn: ['tools#make'] } } }`,
        })
        const run = () =>
          Bun.spawnSync({
            cmd: [
              process.execPath,
              path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts'),
              'run',
              'use',
              '--all',
            ],
            cwd: root,
            stdout: 'pipe',
            stderr: 'pipe',
            env: { ...process.env, NO_COLOR: '1', CI: '' },
          })
        const first = run()
        const out = first.stdout.toString() + first.stderr.toString()
        const lines = () => readFileSync(said, 'utf8').trim().split('\n')
        const made = path.join(root, 'packages/tools/made.txt')
        if (mode === 'saved') {
          expect([first.exitCode, out]).toEqual([0, expect.any(String)])
          expect(lines()).toEqual(['tools#make trailing', 'app#use trailing', 'landed'])
          // Saved from what landed: the next run restores it, asking no one.
          await rm(made)
          await rm(said)
          const second = run()
          expect([second.exitCode, second.stderr.toString()]).toEqual([0, expect.any(String)])
          expect([lines(), readFileSync(made, 'utf8')]).toEqual([['app#use trailing'], 'M'])
        } else {
          expect([first.exitCode, lines()]).toEqual([
            1,
            ['tools#make trailing', 'app#use trailing'],
          ])
          await rm(said)
          run()
          expect(lines()[0]).toBe('tools#make trailing')
        }
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    30_000,
  )
}

// With a remote, and so in every distributed run, a cached dependant's key
// was not taken up front: each step of a chain waited for a download the
// main job alone needed (12-22).
it('a cached dependant starts before the files are here, on an empty store and on a warm one', async () => {
  const root = await makeWorkspace({ prefix: 'vx-trailing-chain-' })
  const said = path.join(root, 'said.log')
  try {
    const far = `{
  cache: () => ({ has: async () => null, get: async () => null, put: async () => {} }),
  executor() { return {
  name: 'far',
  capabilities: { remote: true },
  execute: async (req) => {
    const { appendFileSync, writeFileSync } = await import('node:fs')
    appendFileSync(${JSON.stringify(said)}, req.taskId + '\\n')
    const done = { exitCode: 0, durationMs: 1, stdout: '', stderr: '', violations: [] }
    if (req.download !== 'trailing') return done
    const landed = new Promise((ok) =>
      setTimeout(() => {
        writeFileSync(req.cwd + '/made.txt', 'M')
        appendFileSync(${JSON.stringify(said)}, 'landed\\n')
        ok()
      }, 300),
    )
    return { ...done, outputs: { kind: 'trailing', landed } }
  },
} } }`
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource([pluginSource('org/far', far)]),
    )
    const cached = `exec: { command: 'true' }, inputs: { files: ['src.txt'] }, outputs: { files: ['made.txt'] }, cache: true`
    await addProject(root, 'tools', {
      config: `export default { tasks: { make: { ${cached} } } }`,
    })
    await addProject(root, 'app', {
      config: `export default { tasks: { use: { ${cached}, dependsOn: ['tools#make'] } } }`,
    })
    for (const p of ['tools', 'app'])
      await Bun.write(path.join(root, 'packages', p, 'src.txt'), '1')
    for (const store of ['empty', 'warm']) {
      await Bun.write(path.join(root, 'packages/tools/src.txt'), store)
      const p = Bun.spawnSync({
        cmd: [
          process.execPath,
          path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts'),
          'run',
          'use',
          '--all',
        ],
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, NO_COLOR: '1', CI: '' },
      })
      expect([store, p.exitCode, p.stderr.toString()]).toEqual([store, 0, expect.any(String)])
      expect([store, readFileSync(said, 'utf8').trim().split('\n')]).toEqual([
        store,
        ['tools#make', 'app#use', 'landed', 'landed'],
      ])
      await rm(said)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)
