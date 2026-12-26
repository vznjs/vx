// A workspace whose tasks run on workers of their own checkouts, for what a
// worker may save under a task's key.

import { afterEach } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { CORE_BIN, CORE_INDEX, DTE, LOCAL } from './local-e2e-fixture.js'

export let root = ''
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** A task's source: its command, then the rest. */
export const task = (command: string, extra = ''): string =>
  `{ exec: { command: '${command}' }, ${extra} }`
export const CACHED = `inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true`

const REMOTE = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { definePlugin } from ${JSON.stringify(CORE_INDEX)}
const at = (h) => process.env.STORE + '/' + h
const store = definePlugin({ dir: process.env.STORE }, { cache: () => ({
  has: async (h) => (existsSync(at(h)) ? {} : null),
  get: async (h) => (existsSync(at(h)) ? { body: new Blob([readFileSync(at(h))]), durationMs: 1 } : null),
  put: async (h, b) => {
    appendFileSync(at('puts'), h + '\\n')
    writeFileSync(at(h), new Uint8Array(await b.arrayBuffer()))
  },
}) })
// Each worker keeps a cache of its own, as on another machine.
const adapter = local()
const own = { ...adapter, spawn: (a) => adapter.spawn({ ...a, cacheDir: at('worker-' + crypto.randomUUID()) }) }`

/**
 * `remote`: a remote cache kept in folder `STORE` is declared too, its `puts` file naming each upload,
 * and the workers share nothing else.
 */
export async function workspace(
  files: Record<string, string>,
  remote = false,
  machine = "max: 1, cpu: 2, memory: '1GB'",
): Promise<void> {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-inputs-'))
  const all = {
    'package.json': JSON.stringify({ name: 'ws', private: true }),
    '.gitignore': 'dist\n.vx/cache\n',
    '.vx/workspace.mjs': `import { dte } from ${JSON.stringify(DTE)}
import { local } from ${JSON.stringify(LOCAL)}
${remote ? REMOTE : 'const store = undefined, own = local()'}
export default { plugins: [store, dte({ workers: { linux: { machines: { small: { ${machine} } } } }, adapter: own })] }
`,
    ...files,
  }
  for (const [f, text] of Object.entries(all)) {
    await mkdir(path.dirname(path.join(root, f)), { recursive: true })
    await writeFile(path.join(root, f), text)
  }
  await sh(['git', 'init', '-q'])
  await commit()
}

export const commit = async (): Promise<void> => {
  await sh([CORE_BIN, 'lock'])
  await sh(['git', 'add', '-A'])
  await sh(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'commit', '-qm', 'i'])
}

export async function sh(argv: string[], env: Record<string, string> = {}): Promise<string> {
  const p = Bun.spawn(argv, {
    cwd: root,
    env: { ...process.env, VX_CACHE_DIR: path.join(root, '.vx/cache'), ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ])
  if (code !== 0) throw new Error(`${argv.join(' ')}: exit ${code}\n${out}${err}`)
  return out + err
}

export const dte = (...tasks: string[]): Promise<string> =>
  sh([CORE_BIN, 'run', ...tasks], { VX_DTE_RUN: crypto.randomUUID() })

/** What app#build leaves in a clean checkout, after `tasks` ran distributed. */
export async function replayed(tasks: string[]): Promise<string> {
  await dte(...tasks)
  await sh(['git', 'checkout', '-q', '.'])
  await sh(['git', 'clean', '-fdXq', 'app', 'lib'])
  await sh([CORE_BIN, 'run', 'app#build'])
  return readFile(path.join(root, 'app/dist/o'), 'utf8')
}

/** `run` with `STORE` a fresh folder. */
export async function withStore(run: () => Promise<void>): Promise<void> {
  const store = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-store-'))
  process.env['STORE'] = store
  try {
    await writeFile(path.join(store, 'package.json'), '{"name":"e2e-remote"}')
    await run()
  } finally {
    delete process.env['STORE']
    await rm(store, { recursive: true, force: true })
  }
}

/** The keys uploaded so far, one for each upload. */
export const uploads = async (): Promise<string[]> =>
  (await readFile(path.join(process.env['STORE']!, 'puts'), 'utf8')).trim().split('\n')

export const read = (f: string): Promise<string> => readFile(path.join(root, f), 'utf8')

export const SHARED = (
  types: string,
  rules = '',
): string => `import { dte } from ${JSON.stringify(DTE)}
import { local } from ${JSON.stringify(LOCAL)}
export default { ${rules} plugins: [dte({ workers: { ${types} }, adapter: local() })] }
`
export const one = (name: string): string =>
  `${name}: { machines: { small: { max: 1, cpu: 2, memory: '1GB' } } }`

/** A file each command makes on its first try, in no worker's checkout. */
export async function withOnce(run: (once: string) => Promise<void>): Promise<void> {
  const once = path.join(os.tmpdir(), `vx-once-${crypto.randomUUID()}`)
  try {
    await run(once)
  } finally {
    await rm(once, { recursive: true, force: true })
  }
}
