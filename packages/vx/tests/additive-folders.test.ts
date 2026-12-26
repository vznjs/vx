// Two tasks fill one `dist` (`exclusiveOutputs: false`). An empty folder the
// second makes is its output as a file is: cleared before it runs again, saved,
// and laid by a hit. One the first made stays the first's.
import { chmodSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { addProject, gitInitCommit, makeWorkspace } from './helpers/workspace.js'
import { workspaceWith } from './helpers/local-workspace.js'
import { run } from './helpers/orchestrator.js'
import type { Logger } from '../src/report/index.js'

const silent = new Proxy({}, { get: () => () => undefined }) as Logger
const TIMEOUT = 30_000
let root: string
let app: string

beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-additive-folders-' })
  await Bun.write(
    path.join(root, '.vx/workspace.mjs'),
    workspaceWith('run: { rules: { exclusiveOutputs: false } }'),
  )
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** `second` runs `command`; both write `dist` and read their own source. */
async function pair(
  command: string,
  opts = '',
  first = 'echo i > dist/index',
  keeps = '',
  secondKeeps = '',
): Promise<void> {
  const task = (cmd: string, src: string, more = ''): string =>
    `{ cache: true, ${more} exec: { command: ${JSON.stringify(`mkdir -p dist; ${cmd}`)}, ${opts} },
       inputs: { files: ['${src}'] }, outputs: { files: ['dist/**'], ${src === 'one' ? keeps : secondKeeps} } }`
  app = await addProject(root, 'app', {
    files: { one: '1', 'src/a': '1' },
    config: `export default { tasks: {
      first: ${task(first, 'one')},
      second: ${task(command, 'src/**', "dependsOn: ['first'],")} } }`,
  })
  await gitInitCommit(root)
}

const go = async (): Promise<string[]> => {
  const r = await run({ cwd: root, tasks: ['second'], log: silent, handleSignals: false })
  expect(r.ok).toBe(true)
  return r.outcomes.map((o) => o.status)
}

/** The files and the empty folders under `dist`. */
const tree = (): string[] => {
  const dist = path.join(app, 'dist')
  return readdirSync(dist, { recursive: true })
    .map(String)
    .filter((f) => {
      const at = path.join(dist, f)
      return !lstatSync(at).isDirectory() || readdirSync(at).length === 0
    })
    .sort()
}

const edit = (file: string, text: string): Promise<void> => writeFile(path.join(app, file), text)

it(
  'a copy lands in the same place on a second build, after an edit of either source',
  async () => {
    await pair('mkdir -p src/up; cp -r src dist/pub')
    const want = ['index', 'pub/a', 'pub/up']
    await go()
    expect(tree()).toEqual(want)
    await edit('src/a', '2')
    await go()
    expect(tree()).toEqual(want)
    await edit('one', '2')
    await go()
    expect(tree()).toEqual(want)
  },
  TIMEOUT,
)

it(
  'a failed try leaves no empty folder to the next one',
  async () => {
    await pair(
      'mkdir dist/assets && if [ -e tried ]; then echo ok > dist/assets/f; else touch tried; exit 1; fi',
      'retries: 1',
    )
    await go()
    expect(tree()).toEqual(['assets/f', 'index'])
  },
  TIMEOUT,
)

it(
  'an empty folder is laid by a hit, and left alone while it lies there',
  async () => {
    await pair('mkdir -p dist/uploads; echo s > dist/server')
    await go()
    await rm(path.join(app, 'dist'), { recursive: true })
    expect(await go()).toEqual(['cache-hit', 'cache-hit'])
    expect(tree()).toEqual(['index', 'server', 'uploads'])
    const was = lstatSync(path.join(app, 'dist/server')).ctimeMs
    await go()
    expect(lstatSync(path.join(app, 'dist/server')).ctimeMs).toBe(was)
    await rm(path.join(app, 'dist/uploads'), { recursive: true })
    await go()
    expect(tree()).toEqual(['index', 'server', 'uploads'])
  },
  TIMEOUT,
)

it(
  "an empty folder another entry left goes on a hit, and the first task's stays",
  async () => {
    await pair(
      'mkdir -p "dist/$(cat src/a)" && echo s > dist/server',
      '',
      'mkdir -p dist/logs; echo i > dist/index',
    )
    await go()
    await edit('src/a', '2')
    await go()
    expect(tree()).toEqual(['2', 'index', 'logs', 'server'])
    await edit('src/a', '1')
    await go()
    expect(tree()).toEqual(['1', 'index', 'logs', 'server'])
  },
  TIMEOUT,
)

it(
  'an empty folder an entry holds stays as the last file of another build in it goes',
  async () => {
    await pair(
      'mkdir -p dist/up; echo s > dist/server; if [ $(cat src/a) = 2 ]; then echo x > dist/up/x; fi',
    )
    await go()
    await edit('src/a', '2')
    await go()
    await edit('src/a', '1')
    await go()
    expect(tree()).toEqual(['index', 'server', 'up'])
  },
  TIMEOUT,
)

it(
  'an empty folder of a build that failed goes on a hit',
  async () => {
    await pair('mkdir -p "dist/$(cat src/a)"; echo s > dist/server; test $(cat src/a) != 2')
    await go()
    await edit('src/a', '2')
    const failed = await run({ cwd: root, tasks: ['second'], log: silent, handleSignals: false })
    expect(failed.ok).toBe(false)
    await edit('src/a', '1')
    await go()
    expect(tree()).toEqual(['1', 'index', 'server'])
  },
  TIMEOUT,
)

it(
  'where the first task keeps its folder, each keeps its own empty ones',
  async () => {
    await pair(
      'mkdir -p src/up; cp -r src dist/pub',
      '',
      'mkdir -p dist/logs; echo i > dist/index',
      'clean: false',
    )
    const want = ['index', 'logs', 'pub/a', 'pub/up']
    await go()
    for (const [file, text] of [
      ['one', '2'],
      ['src/a', '2'],
      ['one', '3'],
    ] as const) {
      await edit(file, text)
      await go()
      expect(tree()).toEqual(want)
    }
    await rm(path.join(app, 'dist'), { recursive: true })
    await go()
    expect(tree()).toEqual(want)
  },
  TIMEOUT,
)

it(
  'an empty folder found from a run that saved nothing is saved where the task keeps its outputs',
  async () => {
    await pair('mkdir -p dist/uploads; echo s > dist/server', '', undefined, '', 'clean: false')
    const r = await run({
      cwd: root,
      tasks: ['second'],
      log: silent,
      handleSignals: false,
      cache: { localRead: false, localWrite: false, remoteRead: false, remoteWrite: false },
    })
    expect(r.ok).toBe(true)
    await go()
    await rm(path.join(app, 'dist'), { recursive: true })
    await go()
    expect(tree()).toEqual(['index', 'server', 'uploads'])
  },
  TIMEOUT,
)

it(
  'the first task keeps its empty folder as the last file of the second in it goes',
  async () => {
    await pair(
      'if [ $(cat src/a) = 1 ]; then echo x > dist/logs/x; fi; ls dist > dist/list',
      '',
      'mkdir -p dist/logs; echo i > dist/index',
      'clean: false',
    )
    await edit('src/a', '2')
    await go()
    await edit('src/a', '1')
    await go()
    await edit('src/a', '3')
    await edit('one', '2')
    await go()
    expect(tree()).toEqual(['index', 'list', 'logs'])
  },
  TIMEOUT,
)

it(
  'a link the second task made does not have both laid on every run',
  async () => {
    await pair('echo p > dist/page; ln -sfn page dist/latest')
    await go()
    await rm(path.join(app, 'dist'), { recursive: true })
    await go()
    const again = await run({ cwd: root, tasks: ['second'], log: silent, handleSignals: false })
    expect(again.outcomes.map((o) => o.cache?.restored)).toEqual([false, false])
  },
  TIMEOUT,
)

// Its entry holds the files it wrote: a hit laid the folder as the first task left it.
it.each([
  ['removes an empty folder', 'rmdir dist/keys'],
  ['removes an empty folder and writes a file', 'rmdir dist/keys; echo x > dist/x'],
  ['takes a folder from others', 'chmod 700 dist/keys'],
  ['takes a folder from others and writes a file', 'chmod 700 dist/keys; echo x > dist/x'],
])(
  'a second task that %s is right after dist is lost',
  async (_, command) => {
    await pair(command, '', 'mkdir -p dist/keys; echo i > dist/index')
    const now = (): unknown[] => [
      tree(),
      (lstatSync(path.join(app, 'dist/keys'), { throwIfNoEntry: false })?.mode ?? 0) & 0o777,
    ]
    await go()
    const built = now()
    await rm(path.join(app, 'dist'), { recursive: true })
    await go()
    expect(now()).toEqual(built)
  },
  TIMEOUT,
)

it(
  'a retry finds the folders the failed try removed or closed as they were',
  async () => {
    const look = 'stat -c %a dist/keys dist/pub >> seen || stat -f %Lp dist/keys dist/pub >> seen'
    await pair(
      `${look}; if [ -e tried ]; then echo x > dist/x; exit 0; fi; touch tried; rmdir dist/keys; chmod 700 dist/pub; exit 1`,
      'retries: 1',
      'mkdir -p dist/keys dist/pub; echo p > dist/pub/page',
    )
    await go()
    expect(readFileSync(path.join(app, 'seen'), 'utf8')).toBe('755\n755\n755\n755\n')
    expect(tree()).toEqual(['keys', 'pub/page', 'x'])
  },
  TIMEOUT,
)

it.each([
  ['a link to the sources', 'chmod 755 dist/a; rm -r dist/a; ln -s ../src dist/a'],
  ['a file', 'chmod 755 dist/a; rm -r dist/a; echo f > dist/a'],
  ['a file in the empty one', 'chmod 755 dist/a; rmdir dist/a/b; echo f > dist/a/b'],
  ['nothing', 'chmod 755 dist/a; rmdir dist/a/b; echo f > dist/a/new'],
  ['nothing it may look at', 'chmod 000 dist/a'],
  [
    'a file in one it closed',
    'chmod 755 dist/a; rmdir dist/a/b; echo f > dist/a/b; chmod 555 dist/a',
  ],
])(
  'a retry finds an empty folder where the failed try left %s',
  async (_, fails) => {
    await pair(
      `if [ -e tried ]; then ls -R dist > seen; echo x > dist/x; exit 0; fi; touch tried; ${fails}; exit 1`,
      'retries: 1',
      'mkdir -p dist/a/b; chmod 2555 dist/a',
    )
    await go()
    expect(readFileSync(path.join(app, 'seen'), 'utf8')).toBe(
      'dist:\na\n\ndist/a:\nb\n\ndist/a/b:\n',
    )
    expect(readdirSync(path.join(app, 'src'))).toEqual(['a'])
    expect(lstatSync(path.join(app, 'dist/a')).mode & 0o7777).toBe(0o2555)
    chmodSync(path.join(app, 'dist/a'), 0o755)
  },
  TIMEOUT,
)

it(
  'a task that closes a folder for its own page, or drops its own old folder, is saved',
  async () => {
    const status = async (): Promise<string | undefined> => (await go()).at(-1)
    await pair(
      'v=$(cat src/a); chmod 700 dist/keys; echo x > dist/keys/x; for d in dist/own-*; do [ $d = dist/own-$v ] || rm -rf $d; done; mkdir -p dist/own-$v; echo p > dist/own-$v/page',
      '',
      'mkdir -p dist/keys; echo i > dist/keys/index',
      '',
      'clean: false',
    )
    await go()
    expect(await status()).toBe('cache-hit')
    await rm(path.join(app, 'dist'), { recursive: true })
    expect(await status()).toBe('cache-hit')
    expect(lstatSync(path.join(app, 'dist/keys')).mode & 0o777).toBe(0o700)
    await edit('src/a', '2')
    await go()
    expect(tree()).toEqual(['keys/index', 'keys/x', 'own-2/page'])
    expect(await status()).toBe('cache-hit')
  },
  TIMEOUT,
)
