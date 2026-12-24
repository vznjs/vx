// A project whose tasks fill one kept `dist`, and the tool they run.
import { readdirSync, readFileSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect } from 'bun:test'
import { vx } from './vx.js'
import { addProject, gitIn, makeWorkspace } from './workspace.js'

export const TIMEOUT = 60_000
export let root = ''
export let app = ''

/** Call it once in each file. */
export function removeEach(): void {
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })
}

// As `tsc --incremental`: a record of what each output was built from, written
// last; an output is written only where its source is not the record's.
const INC = `import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
const [ext, rec, from = 'src'] = process.argv.slice(2)
const had = existsSync(rec) ? JSON.parse(readFileSync(rec, 'utf8')) : {}
const now = {}
const extra = existsSync('types') ? readFileSync('types/x', 'utf8') : ''
mkdirSync('dist', { recursive: true })
for (const f of readdirSync(from)) {
  now[f] = readFileSync(from + '/' + f, 'utf8') + (ext === 'd' && f === 'one' ? extra : '')
  if (had[f] !== now[f]) writeFileSync('dist/' + f + '.' + ext, now[f])
  if (existsSync('die')) {
    const how = readFileSync('die', 'utf8').trim()
    rmSync('die')
    if (how === 'exit') process.exit(1)
    process.kill(process.pid, how)
    await Bun.sleep(1000)
  }
}
for (const f of Object.keys(had)) if (now[f] === undefined) rmSync('dist/' + f + '.' + ext, { force: true })
writeFileSync(rec, JSON.stringify(now))
`
export const task = (ext: string, more: string, exec = ''): string =>
  `{ ${more} exec: { command: 'bun inc.mjs ${ext} .rec-${ext}' ${exec} },
     outputs: { files: ['dist/**', '.rec-${ext}'], clean: false }, cache: true }`

export async function setUp(tasks: string): Promise<void> {
  root = await makeWorkspace({ prefix: 'vx-kept-shared-', workspaceFile: false })
  await writeFile(
    path.join(root, '.vx/workspace.mjs'),
    `export default { plugins: [], run: { rules: { exclusiveOutputs: false } } }`,
  )
  await writeFile(
    path.join(root, '.gitignore'),
    '.vx/cache/\n.vx/tmp/\ndist\n.rec-*\ndie\n.hung\ngen\n',
  )
  app = await addProject(root, 'app', {
    config: `export default { tasks: ${tasks} }`,
    files: { 'src/one': 'v1\n', 'src/two': 'v1\n', 'inc.mjs': INC },
  })
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
}
export const src = (f: string, text: string) => writeFile(path.join(app, 'src', f), `${text}\n`)
export const run = async (code = 0): Promise<string> => {
  const r = await vx(root, ['run', 'packages/app#build'])
  expect(r.code, r.text).toBe(code)
  return r.text
}
export const dist = (): string[] => readdirSync(path.join(app, 'dist')).toSorted()
export const holds = (f: string): string => readFileSync(path.join(app, 'dist', f), 'utf8').trim()
/** What a fresh checkout gets from the cache. */
export async function fresh(): Promise<void> {
  for (const f of ['dist', '.rec-js', '.rec-d'])
    await rm(path.join(app, f), { recursive: true, force: true })
  await run()
}
