// Servers of one dependant are held back together until every cached task on
// them is known to hit. One that cannot be held, or a cached task between two
// dependants, let all of them go: a dev server booted on every cached run.

import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { run } from './helpers/orchestrator.js'
import { addProject, makeWorkspace, silentLogger, TIMEOUT } from './helpers/orchestrator-fixture.js'

type Kind = 'server' | 'build' | 'tool'

for (const [name, tasks, may] of [
  [
    "another package's server beside one whose own package reads it",
    {
      'api#dev': ['server', []],
      'api#client': ['build', ['api#dev']],
      'web#dev': ['server', ['api#dev']],
      'e2e#test': ['build', ['api#client', 'web#dev']],
    },
    ['api#dev'],
  ],
  [
    'a server under a build between two of its dependants',
    {
      'api#dev': ['server', []],
      'client#gen': ['tool', ['api#dev']],
      'web#build': ['build', ['client#gen']],
      'e2e#test': ['build', ['api#dev', 'web#build']],
    },
    [],
  ],
  [
    'one with no dependant in its own project, beside one with',
    {
      'api#dev': ['server', []],
      'web#dev': ['server', []],
      'api#int': ['build', ['api#dev']],
      'e2e#test': ['build', ['web#dev', 'api#int']],
    },
    ['api#dev'],
  ],
  [
    'one behind a server that starts, beside a build in its own project',
    {
      'api#dev': ['server', []],
      'api#client': ['build', ['api#dev']],
      'web#build': ['build', ['api#client']],
      'web#dev': ['server', ['api#dev']],
      'e2e#test': ['build', ['web#dev', 'web#build']],
    },
    ['api#dev'],
  ],
] as [string, Record<string, [Kind, string[]]>, string[]][])
  it(
    `a cached run starts no server: ${name}`,
    async () => {
      const fixture = await makeWorkspace('vx-held-apart-')
      const log = path.join(fixture.root, '.vx', 'started')
      try {
        const projects = new Map<string, string[]>()
        for (const [id, [kind, deps]] of Object.entries(tasks)) {
          const [project, task] = id.split('#') as [string, string]
          const exec =
            kind === 'server'
              ? `exec: { command: 'echo ${id} >> ${log}; echo READY; exec sleep 30', persistent: { readyWhen: 'READY' } }`
              : `exec: { command: 'mkdir -p dist; echo x > dist/${task}' }, outputs: { files: ['dist/${task}'] }, cache: true`
          const runtime = kind === 'tool' ? `, runtime: ['echo v1']` : ''
          const own = projects.get(project) ?? []
          own.push(
            `'${task}': { dependsOn: ${JSON.stringify(deps)}, ${exec}, inputs: { files: ['src/**']${runtime} } }`,
          )
          projects.set(project, own)
        }
        for (const [project, own] of projects)
          await addProject(fixture.root, project, `export default { tasks: { ${own.join(', ')} } }`)
        appendFileSync(path.join(fixture.root, '.gitignore'), 'dist\n')
        const once = async (): Promise<string[]> => {
          rmSync(log, { force: true })
          const r = await run({
            cwd: fixture.root,
            tasks: ['e2e#test'],
            log: silentLogger(fixture),
          })
          expect(r.ok).toBe(true)
          return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').sort() : []
        }
        // CONTROL: the first run needs them all.
        expect(await once()).toEqual(Object.keys(tasks).filter((id) => tasks[id]![0] === 'server'))
        for (let i = 0; i < 2; i++)
          expect((await once()).filter((id) => !may.includes(id))).toEqual([])
      } finally {
        rmSync(fixture.root, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )
