// What a task writes at the workspace root (`outputs.workspaceFiles`), kept as
// what it writes in its own project is.

import { existsSync } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { addProject, git, gitInitCommit, makeWorkspace } from './helpers/workspace.js'
import { cleanOutputs, cleanWorkspaceOutputs, resolveOutputs } from '../src/cache/index.js'
import { outputExcluded, relPosix } from '../src/util/index.js'
import { BIN, vxSync } from './helpers/vx.js'

const TIMEOUT = 60_000
let root = ''
afterEach(async () => {
  if (root !== '') await rm(root, { recursive: true, force: true })
  root = ''
})

const vx = (...args: string[]) => {
  const r = vxSync(root, [...args, '--all'])
  if (r.code !== 0) throw new Error(r.text)
  return r.text
}
const text = (rel: string) => readFile(path.join(root, rel), 'utf8')
const put = (rel: string, body: string) => writeFile(path.join(root, rel), body)

const task = (command: string, outputs: string, inputs = `files: ['src/**']`) =>
  `export default { tasks: { build: {
    exec: { command: ${JSON.stringify(command)} },
    inputs: { ${inputs} }, outputs: { ${outputs} }, cache: true,
  } } }\n`

// The key held committed files under `outputs.files` only, so a hit wrote the
// saved page over a newer commit of it, in silence.
it(
  'a hit never writes over a commit, or an edit, of a file under its root outputs',
  async () => {
    root = await makeWorkspace({ prefix: 'vx-root-out-' })
    await addProject(root, 'app', {
      config: task(
        'mkdir -p ../../docs && cat src/a.txt > ../../docs/api.md && echo ran >> ../../ran.log',
        `files: [], workspaceFiles: ['docs/api.md']`,
      ),
      files: { 'src/a.txt': 'one' },
    })
    await put('.gitignore', '.vx/cache\nran.log\n')
    vx('run', 'build')
    gitInitCommit(root)
    vx('run', 'build')
    const settled = (await text('ran.log')).length
    vx('run', 'build')
    expect((await text('ran.log')).length).toBe(settled)

    // A commit from someone else: the task runs, it does not replay.
    await put('docs/api.md', 'fixed by hand')
    git(root, 'commit', '-qam', 'fix the page')
    vx('run', 'build')
    expect((await text('ran.log')).length).toBe(settled + 'ran\n'.length)

    // `--affected` agrees: the page is in the task's key.
    await put('docs/api.md', 'by hand again')
    expect(vxSync(root, ['run', 'build', '--affected=HEAD', '--dry']).text).toContain('app#build')
  },
  TIMEOUT,
)

// `docs/**` names the page and the task updates a part of it: an uncommitted
// edit of the rest was undone by a hit.
it(
  'an edit to a committed page its task updates and reads is kept',
  async () => {
    root = await makeWorkspace({ prefix: 'vx-root-out-' })
    await put(
      'vx.config.mjs',
      task(
        `v=$(cat src/a.txt); sed "1s/.*/$v/" docs/a.md > docs/.t && mv docs/.t docs/a.md`,
        `files: [], workspaceFiles: ['docs/a.md']`,
        `files: ['src/**', 'docs/**']`,
      ),
    )
    await Bun.write(path.join(root, 'src/a.txt'), 'v1')
    await Bun.write(path.join(root, 'docs/a.md'), 'v0\nhand one\n')
    await put('.gitignore', '.vx/cache\n')
    gitInitCommit(root)
    vx('run', 'build')
    vx('run', 'build')
    await put('docs/a.md', 'v1\nhand two\n')
    vx('run', 'build')
    expect(await text('docs/a.md')).toBe('v1\nhand two\n')
  },
  TIMEOUT,
)

// Its only file declaration: the remembered keys held none of its files.
it(
  'a commit to the page is kept where the task names no input file',
  async () => {
    root = await makeWorkspace({ prefix: 'vx-root-out-' })
    await addProject(root, 'app', {
      config: task(
        'if [ -e ../../once.log ]; then exit 0; fi; touch ../../once.log; echo made > ../../docs/api.md',
        `files: [], workspaceFiles: ['docs/api.md']`,
        `files: []`,
      ),
    })
    await Bun.write(path.join(root, 'docs/api.md'), 'first\n')
    await put('.gitignore', '.vx/cache\n*.log\n')
    vx('run', 'build')
    gitInitCommit(root)
    for (let i = 0; i < 3; i++) vx('run', 'build', ...(i === 0 ? ['--force'] : []))
    await put('docs/api.md', 'by hand\n')
    git(root, 'commit', '-qam', 'fix the page')
    vx('run', 'build')
    expect(await text('docs/api.md').catch(() => 'cleared')).not.toBe('made\n')
  },
  TIMEOUT,
)

// A server built into `dist/apps/web` with its packages beside it: every
// `node_modules` was left out of a root output, unsaid.
it(
  'a root output keeps the node_modules its build wrote, and never an installed one',
  async () => {
    root = await makeWorkspace({ prefix: 'vx-root-out-' })
    const out = 'dist/apps/web'
    await addProject(root, 'web', {
      config: task(
        `mkdir -p ../../${out}/node_modules/dep && echo s > ../../${out}/server.js && cp src/a.txt ../../${out}/node_modules/dep/index.js`,
        `files: [], workspaceFiles: ['${out}/**']`,
      ),
      files: { 'src/a.txt': 'v1' },
    })
    await addProject(root, 'lib', {
      config: task(
        'mkdir -p gen && cp src/a.txt gen/a.js',
        `files: [], workspaceFiles: ['packages/lib/**/*.js']`,
      ),
      files: { 'src/a.txt': 'v1', 'node_modules/installed/index.js': 'installed' },
    })
    await put('.gitignore', '.vx/cache\nnode_modules\ndist\ngen\n')
    gitInitCommit(root)
    const dep = `${out}/node_modules/dep/index.js`
    vx('run', 'build')
    await rm(path.join(root, 'dist'), { recursive: true })
    vx('run', 'build')
    expect(await text(dep)).toBe('v1')
    await put('packages/web/src/a.txt', 'v2')
    await put('packages/lib/src/a.txt', 'v2')
    vx('run', 'build')
    await put('packages/web/src/a.txt', 'v1')
    vx('run', 'build')
    expect(await text(dep)).toBe('v1')
    expect(await text('packages/lib/node_modules/installed/index.js')).toBe('installed')
  },
  TIMEOUT,
)

// A generator that writes into a package kept in git with no `vx.config`: the
// clean took the package's install with it, on every run and in silence.
it(
  'a root output over a committed package leaves what is installed there alone',
  async () => {
    root = await makeWorkspace({ prefix: 'vx-root-out-' })
    const write = (dir: string) =>
      `mkdir -p ../../${dir}/src && cp src/a.txt ../../${dir}/src/api.ts`
    await addProject(root, 'gen', {
      config: task(
        `${write('sdks/one')} && ${write('sdks/two')} && ${write('sdks/new')} && ${write('out/app')} && mkdir -p ../../out/app/node_modules/dep && cp src/a.txt ../../out/app/node_modules/dep/index.js && mkdir -p ../../deploy/node_modules/dep && cp src/a.txt ../../deploy/node_modules/dep/index.js`,
        `files: [], workspaceFiles: ['sdks/{one,two}/**', '!sdks/one/package.json', '!sdks/two/package.json', 'sdks/new/**', '!sdks/new/package.json', 'out/app/**', 'deploy/**']`,
      ),
      files: { 'src/a.txt': 'v1' },
    })
    // `new` is generated, and git ignores all of it.
    const installed = ['one', 'two', 'new'].map((p) => `sdks/${p}/node_modules/dep/index.js`)
    for (const p of ['one', 'two', 'new']) {
      await mkdir(path.join(root, `sdks/${p}/node_modules/dep`), { recursive: true })
      await put(`sdks/${p}/package.json`, `{"name":"${p}"}`)
      await put(`sdks/${p}/node_modules/dep/index.js`, 'installed')
    }
    // A build kept in git, its packages too: those are the build's.
    await mkdir(path.join(root, 'out/app/node_modules/dep'), { recursive: true })
    await put('out/app/package.json', '{"name":"app"}')
    await mkdir(path.join(root, 'out/app/apps/web'), { recursive: true })
    await put('out/app/apps/web/package.json', '{"name":"web"}')
    await put('out/app/node_modules/dep/index.js', 'v0')
    // A build's folder with a `package.json` written by hand: no install fills it.
    await mkdir(path.join(root, 'deploy'))
    await put('deploy/package.json', '{"type":"commonjs"}')
    await put('pnpm-workspace.yaml', "packages: ['packages/*', './sdks/*/', 'out/**']\n")
    await put(
      '.gitignore',
      '.vx/cache\nnode_modules\n!/out/app/node_modules\nsdks/*/src\nsdks/new\n',
    )
    gitInitCommit(root)
    vx('run', 'build')
    expect(await Promise.all(installed.map(text))).toEqual(['installed', 'installed', 'installed'])
    expect(await text('out/app/node_modules/dep/index.js')).toBe('v1')
    // From the cache, over a newer install.
    await put(installed[0]!, 'newer')
    await rm(path.join(root, 'sdks/one/src'), { recursive: true })
    await rm(path.join(root, 'sdks/two/src'), { recursive: true })
    await rm(path.join(root, 'out/app/node_modules'), { recursive: true })
    await rm(path.join(root, 'deploy/node_modules'), { recursive: true })
    expect(vx('run', 'build')).toContain('local 1↓')
    expect(await text('deploy/node_modules/dep/index.js')).toBe('v1')
    expect(await Promise.all(installed.map(text))).toEqual(['newer', 'installed', 'installed'])
    expect(await text('sdks/one/src/api.ts')).toBe('v1')
    expect(await text('out/app/node_modules/dep/index.js')).toBe('v1')
  },
  TIMEOUT,
)

// `current -> rel/2` named as an output: the entry held a copy of the files
// behind it, so going back to 1 left the link on a folder that was gone.
it.each([
  ['project', ''],
  ['workspace', '../../'],
])(
  'a link its task points at its newest build comes back as that link (%s outputs)',
  async (scope, up) => {
    root = await makeWorkspace({ prefix: 'vx-root-out-' })
    const list = `['rel/**', 'current']`
    await addProject(root, 'app', {
      config: task(
        `v=$(cat src/a.txt); mkdir -p ${up}rel/$v; echo $v > ${up}rel/$v/f; ln -sfn rel/$v ${up}current`,
        scope === 'project' ? `files: ${list}` : `files: [], workspaceFiles: ${list}`,
      ),
      files: { 'src/a.txt': '1' },
    })
    await put('.gitignore', '.vx/cache\nrel\ncurrent\n')
    gitInitCommit(root)
    const at = scope === 'project' ? 'packages/app/' : ''
    const build = async (v: string) => {
      await put('packages/app/src/a.txt', v)
      vx('run', 'build')
      return [
        await readlink(path.join(root, `${at}current`)),
        await text(`${at}current/f`),
        existsSync(path.join(root, `${at}rel/${v === '1' ? 2 : 1}`)),
      ]
    }
    expect(await build('1')).toEqual(['rel/1', '1\n', false])
    expect(await build('2')).toEqual(['rel/2', '2\n', false])
    expect(await build('1')).toEqual(['rel/1', '1\n', false])
    await rm(path.join(root, `${at}current`))
    await rm(path.join(root, `${at}rel`), { recursive: true })
    expect(await build('1')).toEqual(['rel/1', '1\n', false])
    expect(await build('2')).toEqual(['rel/2', '2\n', false])
  },
  TIMEOUT,
)

// Emptied, or removed with its folder, as declared: `cp -r public dist`
// lands in `dist/public` where an empty `dist` stands.
it.each([
  ['dist', ['a.txt']],
  ['dist/', ['a.txt']],
  ['dist/**', ['src']],
  ['dist/*', undefined],
])(
  '%s says whether the clear takes the folder itself',
  async (declared, second) => {
    root = await makeWorkspace({ prefix: 'vx-root-out-' })
    await addProject(root, 'app', {
      config: task(
        'ls -d dist >> ../../seen.log 2>/dev/null; cp -r src dist',
        `files: ['${declared}']`,
      ),
      files: { 'src/a.txt': 'one' },
    })
    await put('.gitignore', '.vx/cache\ndist\n*.log\n')
    gitInitCommit(root)
    const dist = path.join(root, 'packages/app/dist')
    vx('run', 'build')
    expect(await readdir(dist)).toEqual(['a.txt'])
    await put('packages/app/src/a.txt', 'two')
    const again = vxSync(root, ['run', 'build', '--all'])
    if (second !== undefined) {
      expect(again.code).toBe(0)
      expect(await readdir(dist)).toEqual(second)
    }
    expect(await text('seen.log').catch(() => '')).toBe(declared.includes('*') ? 'dist\n' : '')
  },
  TIMEOUT,
)

// Followed or kept whole: a link kept beside part of its target lost the rest.
it('a link whose target the other outputs name only in part is followed', async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'vx-root-out-')))
  await Bun.write(path.join(root, 'rel/a.txt'), '')
  await Bun.write(path.join(root, 'rel/b.js'), '')
  await symlink('rel', path.join(root, 'current'))
  const found = async (...outputs: string[]) =>
    (await resolveOutputs({ projectDir: root, outputs, nestedProjectDirs: [] }))
      .map((f) => relPosix(root, f))
      .sort()
  expect(await found('current', 'rel/*.txt')).toEqual([
    'current/a.txt',
    'current/b.js',
    'rel/a.txt',
  ])
  expect(await found('current', 'rel/**')).toEqual(['current', 'rel/a.txt', 'rel/b.js'])
})

it('a root glob over part of a folder never owns the packages installed there', () => {
  const owns = (glob: string, rel: string) => !outputExcluded([glob], 'workspace')(rel)
  expect(owns('tools/**/*.js', 'tools/node_modules/p/i.js')).toBe(false)
  expect(owns('dist/api/**', 'dist/api/node_modules/p/i.js')).toBe(true)
})

it.each([
  ['dist', false],
  ['dist/', false],
  ['{dist,types}', false],
  ['dist/**', true],
  ['dist/*', true],
])('the clear of %s leaves the folder standing: %p', async (declared, stands) => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'vx-root-out-')))
  const args = { outputs: [declared], beforeRun: true }
  for (const file of ['a.txt', undefined])
    for (const clean of [
      () => cleanOutputs({ projectDir: root, nestedProjectDirs: [], ...args }),
      () => cleanWorkspaceOutputs({ workspaceRoot: root, ...args }),
    ]) {
      await mkdir(path.join(root, 'dist'), { recursive: true })
      if (file !== undefined) await writeFile(path.join(root, 'dist', file), '')
      await clean()
      expect(await readdir(root)).toEqual(stands ? ['dist'] : [])
    }
})

// `docker run -v out:/app/dist`: a mount cannot be removed from inside.
const CAN_MOUNT =
  process.platform === 'linux' &&
  Bun.which('unshare') !== null &&
  Bun.spawnSync(['unshare', '-rm', 'true']).exitCode === 0
it.skipIf(!CAN_MOUNT)(
  'an output folder that is a mount is emptied, and the build goes on',
  async () => {
    root = await makeWorkspace({ prefix: 'vx-root-out-' })
    await addProject(root, 'app', {
      config: task('ls -A dist >> ../../seen.log; cat src/a.txt > dist/a.txt', `files: ['dist']`),
      files: { 'src/a.txt': 'one', 'dist/old.txt': '', 'back/old.txt': '' },
    })
    await put('.gitignore', '.vx/cache\ndist\nback\n*.log\n')
    vxSync(root, ['lock'])
    gitInitCommit(root)
    const script =
      'mount --bind packages/app/back packages/app/dist && exec "$1" "$2" run build --all'
    const r = Bun.spawnSync(['unshare', '-rm', 'sh', '-c', script, 'sh', process.execPath, BIN], {
      cwd: root,
      env: { ...process.env, VX_CACHE_DIR: path.join(root, '.vx/cache') },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect([r.exitCode, r.stderr.toString()]).toEqual([0, ''])
    expect(await text('seen.log')).toBe('')
    expect(await readdir(path.join(root, 'packages/app/back'))).toEqual(['a.txt'])
  },
  TIMEOUT,
)

// Only the links git tracks were asked: over another, the reader's key was
// taken before the producer had restored, and every clean copy built again.
for (const [name, ignored, inputs] of [
  ['git does not track', '', `files: ['src/**']`],
  ['git ignores and the inputs name', 'src/lnk\n', `files: ['src/a.txt', 'src/lnk']`],
] as const)
  it(
    `a clean copy hits over a link to a root output ${name}`,
    async () => {
      root = await makeWorkspace({ prefix: 'vx-root-link-' })
      await addProject(root, 'lib', {
        config: task(
          'mkdir -p ../../shared && cat src/a.txt > ../../shared/g.txt',
          `files: [], workspaceFiles: ['shared/**']`,
        ),
        files: { 'src/a.txt': 'one' },
      })
      const app = await addProject(root, 'app', {
        config: task('cat src/lnk > out.txt', `files: ['out.txt']`, inputs).replace(
          'build: {',
          `build: { dependsOn: ['lib#build'],`,
        ),
        files: { 'src/a.txt': 'x' },
      })
      await put('.gitignore', `.vx/cache\nout.txt\nshared\n${ignored}`)
      gitInitCommit(root)
      await symlink('../../../shared/g.txt', path.join(app, 'src/lnk'))
      for (const local of ['local 2↑', 'local 2✓', 'local 2↓']) {
        if (local.endsWith('↓')) {
          await rm(path.join(root, 'shared'), { recursive: true })
          await rm(path.join(app, 'out.txt'))
        }
        const out = vx('run', 'build')
        expect(out).not.toContain('not saved')
        expect(out).toContain(local)
        expect(await text('packages/app/out.txt')).toBe('one')
      }
    },
    TIMEOUT,
  )

// Where no task can read a root output its producer's dependants are keyed up
// front, before the producer runs. Each of these reads one all the same.
for (const [name, out, link, inputs] of [
  ['named with a trailing slash', 'shared/', undefined, `workspaceFiles: ['shared/g.txt']`],
  ['through a link at the root', 'shared/**', ['lnk', 'shared'], `workspaceFiles: ['lnk/**']`],
  [
    'through a link in the package',
    'shared/**',
    ['packages/app/gen', '../../shared'],
    `files: ['gen/**']`,
  ],
  [
    'through a link of its folder',
    'shared/**',
    ['shared', 'packages/app/gen'],
    `files: ['gen/**']`,
  ],
] as const)
  for (const tasks of name.includes('slash')
    ? [', tasks: []']
    : name.endsWith('its folder')
      ? ['']
      : ['', ', tasks: []'])
    it(
      `a task that reads a root output ${name} builds from what it is now${tasks}`,
      async () => {
        root = await makeWorkspace({ prefix: 'vx-root-read-' })
        await addProject(root, 'lib', {
          config: task(
            'mkdir -p ../../shared && cat src/a.txt > ../../shared/g.txt',
            `files: [], workspaceFiles: ['${out}']`,
          ),
          files: { 'src/a.txt': 'zero' },
        })
        await addProject(root, 'app', {
          config: task(
            'cat ../../shared/g.txt > out.txt',
            `files: ['out.txt']`,
            `${inputs.startsWith('files') ? '' : 'files: [], '}${inputs}${tasks}`,
          ).replace('build: {', `build: { dependsOn: ['lib#build'],`),
          files: { 'src/a.txt': 'x', 'gen/.keep': '' },
        })
        if (link !== undefined) {
          if (link[0].startsWith('packages'))
            await rm(path.join(root, link[0]), { recursive: true })
          await symlink(link[1], path.join(root, link[0]))
        }
        await put('.gitignore', '.vx/cache\nout.txt\n')
        gitInitCommit(root)
        for (const v of ['a', 'b', 'a', 'b']) {
          await put('packages/lib/src/a.txt', v)
          vx('run', 'build')
          expect(await text('packages/app/out.txt')).toBe(v)
        }
      },
      TIMEOUT,
    )
