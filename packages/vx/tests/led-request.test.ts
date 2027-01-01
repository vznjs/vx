// What a machine that runs this run's tasks is told of its variables
// (`ledRequest`), and what its tasks then see (`setLeadEnv`).

import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { TaskNode } from '../src/graph/index.js'
import { ledRequest } from '../src/orchestrator/led-request.js'
import { asLeadPrints, setLeadEnv, swapRoot, taskEnvSource } from '../src/util/index.js'

const node = (id: string, config: object, requested = false): [string, TaskNode] => [
  id,
  { id, deps: [], config, requested } as unknown as TaskNode,
]
/** A run of one task that keys `env` and is passed `passThrough`. */
const told = (env: readonly string[], passThrough: readonly string[] = []) =>
  ledRequest(
    new Map([
      node('p#t', { inputs: { files: [], env }, exec: { command: 'x', env: { passThrough } } }),
    ]),
    {},
    '/lead',
  ).env

const NAMES = ['HOME', 'CARGO_HOME', 'CI', 'LED_A', 'LED_B', 'LED_SECRET', 'LED_OFF']
const before = new Map(NAMES.map((n) => [n, process.env[n]]))
const set = (name: string, value: string | undefined): void => {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}
beforeEach(() => {
  for (const [n, v] of Object.entries({ HOME: '/home/lead', CARGO_HOME: '/lead/cargo', CI: '1' }))
    set(n, v)
  set('LED_A', 'a')
  set('LED_B', '/lead/p/x')
  set('LED_SECRET', 's')
  set('LED_OFF', undefined)
})
afterEach(() => {
  setLeadEnv(undefined)
  for (const [n, v] of before) set(n, v)
})

describe('ledRequest', () => {
  it('sends the variables every task gets, and never the path or homes of this machine', () => {
    const env = told([])
    expect(env['CI']).toBe('1')
    for (const own of ['PATH', 'HOME', 'CARGO_HOME'])
      expect([own, own in env]).toEqual([own, false])
  })
  it('sends a home a key holds, and none only passed through', () => {
    expect(told(['HOME'])['HOME']).toBe('/home/lead')
    expect('HOME' in told([], ['HOME', 'PATH'])).toBe(false)
  })
  it('sends what the tasks name, by wildcard too, and nothing else', () => {
    expect(told(['LED_A'])).toMatchObject({ LED_A: 'a' })
    expect('LED_SECRET' in told(['LED_A'])).toBe(false)
    const env = told([], ['LED_*', '!LED_SECRET'])
    expect(Object.keys(env).filter((n) => n.startsWith('LED_'))).toEqual(['LED_A', 'LED_B'])
  })
  it('sends no variable that is unset, so it stays unset there', () => {
    expect('LED_OFF' in told(['LED_OFF'])).toBe(false)
  })
  it('sends a variable named __proto__ as any other', () => {
    // Only a process started with it has one.
    const src = (f: string) => JSON.stringify(path.join(import.meta.dir, '../src', f))
    const code = `
const { ledRequest } = await import(${src('orchestrator/led-request.ts')})
const config = { inputs: { files: [], env: ['__proto__'] }, exec: { command: 'x' } }
const { env } = ledRequest(new Map([['p#t', { id: 'p#t', deps: [], config }]]), {}, '/lead')
console.log(JSON.stringify(env))`
    const r = Bun.spawnSync([process.execPath, '-e', code], {
      env: { PATH: process.env['PATH'], ['__proto__']: 'p' },
    })
    expect(r.stdout.toString().trim()).toBe('{"__proto__":"p"}')
  })
  it('names the tasks asked for, not the ones they need', () => {
    const nodes = new Map([node('p#dep', { exec: { command: 'x' } }), node('p#t', {}, true)])
    const { tasks, root } = ledRequest(nodes, {}, '/lead')
    expect({ tasks, root }).toEqual({ tasks: ['p#t'], root: '/lead' })
  })
})

describe('a task led from another machine', () => {
  const lead = (env: Record<string, string>) =>
    setLeadEnv({ env: { ...env }, root: '/lead', here: '/here' })

  it('sees the variables of the machine that leads, and this one only for its path and homes', () => {
    lead({ CI: 'there', LED_A: 'there' })
    const env = taskEnvSource({ keyed: [] })
    expect(env['LED_A']).toBe('there')
    expect(env['CI']).toBe('there')
    expect(env['HOME']).toBe('/home/lead')
    expect(env['PATH']).toBe(process.env['PATH']!)
    // Set on this machine alone: neither its command nor its key sees it.
    expect('LED_SECRET' in env).toBe(false)
    expect('LED_SECRET' in taskEnvSource()).toBe(false)
  })
  it('runs under the home its key holds', () => {
    lead({ HOME: '/home/there' })
    expect(taskEnvSource({ keyed: ['HOME'] })['HOME']).toBe('/home/there')
    expect(taskEnvSource({ keyed: ['HO*'] })['HOME']).toBe('/home/there')
    expect(taskEnvSource({ keyed: ['HO*', '!HOME'] })['HOME']).toBe('/home/lead')
  })
  it('keeps a home its key holds unset where the machine that leads has none', () => {
    lead({})
    expect('CARGO_HOME' in taskEnvSource({ keyed: ['CARGO_HOME'] })).toBe(false)
    expect(taskEnvSource({ keyed: [] })['CARGO_HOME']).toBe('/lead/cargo')
  })
  it('spawns with a path into that checkout spelled as this one, and keys it as it was sent', () => {
    lead({ LED_B: '/lead/p/x:/leader/y' })
    expect(taskEnvSource({ keyed: [] })['LED_B']).toBe('/here/p/x:/leader/y')
    expect(taskEnvSource()['LED_B']).toBe('/lead/p/x:/leader/y')
  })
  it('prints this checkout as the one that leads', () => {
    lead({})
    expect(asLeadPrints('at /here/p/a.ts:1, /here-2 and /x/here')).toBe(
      'at /lead/p/a.ts:1, /here-2 and /x/here',
    )
    setLeadEnv(undefined)
    expect(asLeadPrints('/here/p')).toBe('/here/p')
  })
  it('takes the new path as plain text', () => {
    expect(swapRoot('/a.b/c /aXb/c', '/a.b', "/$&/$'")).toBe("/$&/$'/c /aXb/c")
  })
})
