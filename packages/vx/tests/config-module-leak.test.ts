// A module several configs import is evaluated once per process, so one
// config's change to it reached every config evaluated after it: b locked
// `echo a,b` beside a, and `echo b` alone or when a loaded later. A change
// to a shared module's exported values is refused, naming the module and
// the config that made it.
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { loadProjectConfigs } from '../src/workspace/project-loader.js'

async function load(shared: string, sources: string[], schemas = '', env = ''): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vx-modleak-'))
  try {
    await writeFile(path.join(dir, 's.mjs'), shared)
    await writeFile(path.join(dir, 'env.mjs'), env)
    await writeFile(path.join(dir, 'data.json'), '{"reg":[]}')
    await writeFile(path.join(dir, 'package.json'), '{"name":"@acme/preset","main":"s.mjs"}')
    await mkdir(path.join(dir, 'node_modules/@acme'), { recursive: true })
    await mkdir(path.join(dir, 'node_modules/schemas'))
    await writeFile(path.join(dir, 'node_modules/schemas/index.js'), schemas)
    await symlink('../..', path.join(dir, 'node_modules/@acme/preset'))
    const files = await Promise.all(
      sources.map(async (src, i) => {
        const file = path.join(dir, `p${i}`, 'vx.config.mjs')
        await mkdir(path.dirname(file), { recursive: true })
        await writeFile(file, src)
        return file
      }),
    )
    return await loadProjectConfigs(files).then(
      (configs) => `loaded ${configs.map((c) => c.tasks?.['t']?.exec?.command).join(' | ')}`,
      (err: Error) => err.message.replaceAll(dir, '<dir>'),
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const reg = 'export const reg = []\nexport const preset = { tasks: {} }\n'
const task = (command: string) =>
  `export default { tasks: { t: { exec: { command: ${command} } } } }\n`
const pushes = (p: string) =>
  `import { reg } from '../s.mjs'\nreg.push('${p}')\n${task("'echo ' + reg.join(',')")}`
const reads = `import { reg } from '../s.mjs'\n${task("'echo ' + reg.join(',')")}`
const refused = (n: number, exports: string) =>
  `<dir>/p${n}/vx.config.mjs changed ${exports} of <dir>/s.mjs while it was evaluated, and another project config imports that module: configs share one evaluation of it, so what they read from it depended on which loaded first; build a config's own value (\`[...list, x]\`, \`{ ...preset }\`) instead of changing a shared one`

it('two configs that change a shared module are refused, naming the first', async () => {
  expect(await load(reg, [pushes('a'), pushes('b')])).toBe(refused(0, 'export reg'))
})

it('one config that changes a shared module another only reads is refused, either order', async () => {
  expect(await load(reg, [pushes('a'), reads])).toBe(refused(0, 'export reg'))
  expect(await load(reg, [reads, pushes('b')])).toBe(refused(1, 'export reg'))
})

it('a change deep in a shared default or named object is refused', async () => {
  const edits = `import { preset } from '../s.mjs'\npreset.tasks.t = { exec: { command: 'echo edited' } }\nexport default preset\n`
  const copies = `import { preset } from '../s.mjs'\nexport default { ...preset }\n`
  expect(await load(reg, [copies, edits])).toBe(refused(1, 'export preset'))
})

it('configs that only read a shared module load as before', async () => {
  // CONTROL: copying is not changing, and a module one config imports alone is its own.
  const copiesA = `import { reg } from '../s.mjs'\n${task("'echo ' + [...reg, 'a'].join(',')")}`
  const copiesB = `import { reg } from '../s.mjs'\n${task("'echo ' + [...reg, 'b'].join(',')")}`
  expect(await load(reg, [copiesA, reads, copiesB])).toBe('loaded echo a | echo  | echo b')
  expect(await load(reg, [pushes('a')])).toBe('loaded echo a')
})

// Only a relative import was looked at: the same preset imported by its
// package's name, or a data file, leaked from one project to the next.
it('a shared module imported by package name, and shared data, are held to it too', async () => {
  const byName = (src: string) => src.replace('../s.mjs', '@acme/preset')
  expect(await load(reg, [byName(pushes('a')), byName(reads)])).toBe(refused(0, 'export reg'))
  const data = (body: string) =>
    `import data from '../data.json'\n${body}${task("'echo ' + data.reg.join(',')")}`
  expect(await load(reg, [data("data.reg.push('a')\n"), data('')])).toBe(
    refused(0, 'export default, export reg').replace('s.mjs', 'data.json'),
  )
  // CONTROL: read alone, both load.
  expect(await load(reg, [byName(reads), byName(reads), data(''), data('')])).toBe(
    'loaded echo  | echo  | echo  | echo ',
  )
})

it('an exported object of a package’s class may fill a cache of its own as configs use it', async () => {
  // A schema that notes its keys on the first `parse` read as changed.
  const schemas = `exports.Schema = class Schema {
  keys = null
  parse(o) { this.keys ??= Object.keys(o); return o.out }
}
`
  const shared = `import { Schema } from 'schemas'\nexport const Options = new Schema()\n`
  const uses = `import { Options } from '../s.mjs'\n${task("'echo ' + Options.parse({ out: 'dist' })")}`
  expect(await load(shared, [uses, uses], schemas)).toBe('loaded echo dist | echo dist')
})

it("a change to an object of a package's class is refused when another config reads it", async () => {
  // `b` was locked with the flag `a` had added.
  const flags = `exports.Flags = class Flags {
  list = ['base']
  add(f) { this.list.push(f); return this }
}
`
  const shared = `import { Flags } from 'schemas'\nexport const flags = new Flags()\n`
  const uses = `import { flags } from '../s.mjs'\n`
  const adds = `${uses}flags.add('a-only')\n${task("'echo ' + flags.list.join(' ')")}`
  const readsIt = `${uses}${task("'echo ' + flags.list.join(' ')")}`
  expect(await load(shared, [adds, readsIt], flags)).toBe(refused(0, 'export flags'))
  // Between two that make the same change, whichever loads first.
  const sets = `${uses}flags.jsx = 'jsx'\n${task("'echo jsx'")}`
  const readsJsx = `${uses}${task("'echo ' + flags.jsx")}`
  expect(await load(shared, [sets, readsJsx, sets], flags)).toBe(refused(0, 'export flags'))
  // CONTROL: a change no other config reads leaves every value its own.
  expect(await load(shared, [sets, `${uses}${task("'echo b'")}`], flags)).toBe(
    'loaded echo jsx | echo b',
  )
})

it('many configs that fill one schema are looked at again in one worker, not one each', async () => {
  // 1,000 configs that share a zod schema locked in 28 s instead of 0.8.
  const schemas = `exports.Schema = class Schema {
  keys = null
  seen = new Map()
  parse(o) { this.keys ??= Object.keys(o); this.seen.set('out', this.keys); return o.out }
}
`
  const shared = `import { Schema } from 'schemas'\nexport const Options = new Schema()\n`
  const uses = `import { Options } from '../s.mjs'\n${task("'echo ' + Options.parse({ out: 'dist' })")}`
  const Real = globalThis.Worker
  let workers = 0
  globalThis.Worker = class extends Real {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options)
      workers++
    }
  }
  try {
    const said = await load(shared, Array<string>(12).fill(uses), schemas)
    expect(said).toBe(`loaded ${Array<string>(12).fill('echo dist').join(' | ')}`)
  } finally {
    globalThis.Worker = Real
  }
  expect(workers).toBe(1)
})

it('a schema that keeps part of its cache out of reach still locks', async () => {
  // Put back, `ready` would be false beside a filled `#keys`.
  const schemas = `exports.Schema = class Schema {
  ready = false
  #keys
  parse(o) {
    if (!this.ready) { if (this.#keys) return 'twice'; this.#keys = Object.keys(o); this.ready = true }
    return o.out
  }
}
`
  const shared = `import { Schema } from 'schemas'\nexport const Options = new Schema()\n`
  const uses = `import { Options } from '../s.mjs'\n${task("'echo ' + Options.parse({ out: 'dist' })")}`
  expect(await load(shared, [uses, uses, uses], schemas)).toBe(
    'loaded echo dist | echo dist | echo dist',
  )
})

it('a change kept in a private field, or behind a closure, is refused when another config reads it', async () => {
  // `size` alone is put back: `b` found the flag of `a` as it had in the round.
  const uses = `import { flags } from '../s.mjs'\n`
  const shared = `import { Flags } from 'schemas'\nexport const flags = new Flags()\n`
  const adds = `${uses}flags.add('a-only')\n${task("'echo ' + flags")}`
  const readsIt = `${uses}${task("'echo ' + flags")}`
  const hidden = `exports.Flags = class Flags {
  size = 0
  #set = new Set(['base'])
  add(f) { this.size = this.#set.add(f).size }
  toString() { return [...this.#set].join(' ') }
}
`
  expect(await load(shared, [adds, readsIt], hidden)).toBe(refused(0, 'export flags'))
  // Between two that add the same flag, whichever loads first.
  expect(await load(shared, [adds, readsIt, adds], hidden)).toBe(refused(0, 'export flags'))
  const closed = `const set = new Set(['base'])
exports.Flags = class Flags {
  size = 0
  add(f) { this.size = set.add(f).size }
  toString() { return [...set].join(' ') }
}
`
  expect(await load(shared, [adds, readsIt], closed)).toBe(refused(0, 'export flags'))
})

it('a change to an exported object of a built-in class is refused', async () => {
  for (const [made, change] of [
    ['/a/g', "k.test('a')"],
    ["new Error('x')", "k.message = 'y'"],
  ]) {
    const uses = `import { k } from '../s.mjs'\n`
    const said = await load(`export const k = ${made}\n`, [
      `${uses}${change}\n${task("'echo'")}`,
      `${uses}${task("'echo'")}`,
    ])
    expect(said).toBe(refused(0, 'export k'))
  }
})

it('a change to an object of a class a file exports with no name is refused', async () => {
  for (const head of ['class', 'class extends Object']) {
    const said = await load(
      `import Env from './env.mjs'\nexport const env = new Env()\n`,
      [
        `import { env } from '../s.mjs'\nenv.flags += ' a-only'\n${task("'echo ' + env.flags")}`,
        `import { env } from '../s.mjs'\n${task("'echo ' + env.flags")}`,
      ],
      '',
      `export default ${head} { flags = 'base' }\n`,
    )
    expect(said).toBe(refused(0, 'export env'))
  }
})

it("a change to an exported object of the workspace's own class is refused", async () => {
  // `b` was locked with the flags `a` had added.
  for (const env of ['class Env', 'const Env = class', 'let Env; Env = (class']) {
    const shared = `${env} { flags = 'base' }${env.includes('(') ? ')' : ''}\nexport const env = new Env()\n`
    const flags = `import { env } from '../s.mjs'\n`
    const said = await load(shared, [
      `${flags}env.flags += ' a-only'\n${task("'echo ' + env.flags")}`,
      `${flags}${task("'echo ' + env.flags")}`,
    ])
    expect(said).toBe(refused(0, 'export env'))
  }
})
