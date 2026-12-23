// A global one config set reached every config loaded after it in the
// process: `vx run --all` read it, `--filter` of the reader alone did not,
// so one config gave two task commands by what else loaded (D-122). A
// global a config adds or replaces is put back and refused, naming it.
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { loadProjectConfigs } from '../src/workspace/project-loader.js'

async function load(sources: string[]): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-global-'))
  try {
    const files = await Promise.all(
      sources.map(async (src, i) => {
        const file = path.join(dir, `p${i}`, 'vx.config.mjs')
        await Bun.write(file, src)
        return file
      }),
    )
    return await loadProjectConfigs(files).then(
      (configs) => `loaded ${JSON.stringify(configs.map((c) => c.tasks))}`,
      (err: Error) => err.message.replaceAll(dir, '<dir>'),
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const refused = (n: number, key: string) =>
  `<dir>/p${n}/vx.config.mjs changed globalThis.${key} while it was evaluated — a config must not change the built-ins vx runs on: other configs are read through them and cache keys are made with them; a constant configs share goes in a module each one imports`
const innocent = 'export default { tasks: {} }\n'

it('a global a config adds is removed and refused, alone or among others', async () => {
  const adds = `globalThis.__vxLeak = 'leaked'\n${innocent}`
  expect(await load([adds])).toBe(refused(0, '__vxLeak'))
  expect(await load([innocent, adds, innocent])).toBe(refused(1, '__vxLeak'))
  expect('__vxLeak' in globalThis).toBe(false)
})

it('a global a config adds under a key it works out is refused', async () => {
  const adds = `globalThis[['__vx', 'Leak'].join('')] = 'leaked'\n${innocent}`
  expect(await load([adds])).toBe(refused(0, '__vxLeak'))
  expect(await load([innocent, adds])).toBe(refused(1, '__vxLeak'))
})

it('a global a config replaces is put back and refused', async () => {
  const fetch = globalThis.fetch
  expect(await load([`globalThis.fetch = () => 1\n${innocent}`])).toBe(refused(0, 'fetch'))
  expect(globalThis.fetch).toBe(fetch)
})

it('a config that only reads globals loads', async () => {
  // CONTROL: NaN, a lazily made global, and node built-ins read without a change.
  const reads = `import 'node:path'\nvoid fetch, crypto, navigator, performance, Buffer\nexport default { tasks: { t: { exec: { command: String(Number.isNaN(globalThis.NaN)) } } } }\n`
  expect(await load([reads, innocent])).toBe('loaded [{"t":{"exec":{"command":"true"}}},{}]')
})

// A package may put an entry on `globalThis` as it loads, for a second copy of
// itself to find: no config names it, so none reads it.
it('a global a package adds stays, and one a config names is refused beside it', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-global-pkg-'))
  const at = (name: string, text: string) => Bun.write(path.join(dir, name), text)
  const config = (i: number) => path.join(dir, `p${i}/vx.config.mjs`)
  const say = (files: string[]) =>
    loadProjectConfigs(files).then(
      (c) => `loaded ${c.length}`,
      (err: Error) => err.message.replaceAll(dir, '<dir>'),
    )
  try {
    await at('node_modules/keeps/package.json', '{"name":"keeps","main":"index.mjs"}')
    await at(
      'node_modules/keeps/index.mjs',
      `globalThis.__vxPkgState ??= {}\nglobalThis[Symbol.for('vx pkg (state)')] ??= {}\n`,
    )
    const imports = `import 'keeps'\n${innocent}`
    for (const i of [0, 1, 2, 3, 5]) await at(`p${i}/vx.config.mjs`, imports)
    await at('p4/vx.config.mjs', `globalThis.__vxLeak = 1\n${innocent}`)
    expect(await say([config(0)])).toBe('loaded 1')
    delete (globalThis as Record<string, unknown>)['__vxPkgState']
    expect(await say([config(1), config(2)])).toBe('loaded 2')
    // The config that did change one is named, not the one before it.
    expect(await say([config(3), config(4)])).toBe(refused(4, '__vxLeak'))
    delete (globalThis as Record<string, unknown>)['__vxPkgState']
    // A file a config imports reads the entry: what it holds hangs on the load order.
    await at('shared.mjs', `import 'keeps'\nexport const s = globalThis.__vxPkgState\n`)
    await at('p6/vx.config.mjs', `import '../shared.mjs'\n${innocent}`)
    await at('node_modules/keeps/index.mjs', `globalThis.__vxPkgState = {}\n`)
    await at('node_modules/keeps2/package.json', '{"name":"keeps2","main":"index.mjs"}')
    await at('node_modules/keeps2/index.mjs', `globalThis.__vxPkgState = { two: 1 }\n`)
    await at('p6/vx.config.mjs', `import 'keeps2'\nimport '../shared.mjs'\n${innocent}`)
    expect(await say([config(6)])).toBe(refused(6, '__vxPkgState'))
  } finally {
    for (const key of ['__vxPkgState', Symbol.for('vx pkg (state)')])
      delete (globalThis as Record<PropertyKey, unknown>)[key]
    await rm(dir, { recursive: true, force: true })
  }
})
