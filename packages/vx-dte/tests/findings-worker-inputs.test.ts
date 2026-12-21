// Failing on main (hardening finds): a worker saves a result under its clean
// key though another task there had changed what the task read.

import { afterEach, expect, it } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { CORE_BIN, DTE, LOCAL } from './local-e2e-fixture.js'

let root = ''
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const task = (command: string, extra = ''): string =>
  `{ exec: { command: '${command}' }, ${extra} }`
const CACHED = `inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true`

async function workspace(files: Record<string, string>): Promise<void> {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-dte-inputs-'))
  const all = {
    'package.json': JSON.stringify({ name: 'ws', private: true }),
    '.gitignore': 'dist\n.vx/cache\n',
    '.vx/workspace.mjs': `import { dte } from ${JSON.stringify(DTE)}
import { local } from ${JSON.stringify(LOCAL)}
export default { plugins: [dte({ workers: { linux: { machines: { small: { max: 1, cpu: 2, memory: '1GB' } } } }, adapter: local() })] }
`,
    ...files,
  }
  for (const [f, text] of Object.entries(all)) {
    await mkdir(path.dirname(path.join(root, f)), { recursive: true })
    await writeFile(path.join(root, f), text)
  }
  await sh(['git', 'init', '-q'])
  await sh([CORE_BIN, 'lock'])
  await sh(['git', 'add', '-A'])
  await sh(['git', '-c', 'user.email=t@vx.local', '-c', 'user.name=t', 'commit', '-qm', 'i'])
}

async function sh(argv: string[], env: Record<string, string> = {}): Promise<string> {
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

/** What app#build leaves in a clean checkout, after `tasks` ran distributed. */
async function replayed(tasks: string[]): Promise<string> {
  await sh([CORE_BIN, 'run', ...tasks], { VX_DTE_RUN: crypto.randomUUID() })
  await sh(['git', 'checkout', '-q', '.'])
  await sh(['git', 'clean', '-fdXq', 'app', 'lib'])
  await sh([CORE_BIN, 'run', 'app#build'])
  return readFile(path.join(root, 'app/dist/o'), 'utf8')
}

it('saves no result built from a root file another task on the worker rewrote', async () => {
  await workspace({
    'shared.json': 'committed\n',
    'vx.config.mjs': `export default { name: 'ws', tasks: { stamp: ${task('echo rewritten > shared.json')} } }`,
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'sleep 1; mkdir -p dist && cat ../shared.json > dist/o',
      CACHED.replace("'src/**'] }", "'src/**'], workspaceFiles: ['shared.json'] }"),
    )} } }`,
  })
  expect(await replayed(['ws#stamp', 'app#build'])).toBe('committed\n')
}, 60_000)

it('saves no result built from a dependency’s output another task on the worker rewrote', async () => {
  await workspace({
    'lib/src/a': 'a',
    'lib/vx.config.mjs': `export default { name: 'lib', tasks: { gen: ${task('mkdir -p dist && echo built > dist/n', CACHED)}, tweak: ${task('echo tweaked > dist/n', "dependsOn: ['gen']")} } }`,
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'sleep 1; mkdir -p dist && cat ../lib/dist/n > dist/o',
      `dependsOn: ['lib#gen'], ${CACHED}`,
    )} } }`,
  })
  expect(await replayed(['lib#tweak', 'app#build'])).toBe('built\n')
}, 60_000)

it('saves no result built from a dependency’s source another task on the worker rewrote', async () => {
  await workspace({
    'lib/src/a': 'committed\n',
    'lib/vx.config.mjs': `export default { name: 'lib', tasks: { check: ${task('true', CACHED.replace("'dist/**'", ''))}, format: ${task('echo formatted > src/a', "dependsOn: ['check']")} } }`,
    'app/src/a': 'a',
    'app/vx.config.mjs': `export default { name: 'app', tasks: { build: ${task(
      'sleep 1; mkdir -p dist && cat ../lib/src/a > dist/o',
      `dependsOn: ['lib#check'], ${CACHED}`,
    )} } }`,
  })
  expect(await replayed(['lib#format', 'app#build'])).toBe('committed\n')
}, 60_000)
