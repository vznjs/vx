// The second half of kept-committed-dist.test.ts, in a file of its own for its time:
// steps in a row over one committed `dist`, tried again, failed or popped.
import { lstatSync, readdirSync } from 'node:fs'
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { keptIsGits, ownStart } from '../src/orchestrator/committed-notes.js'
import {
  app,
  dist,
  holds,
  removeEach,
  root,
  run,
  setUp,
  src,
  task,
  TIMEOUT,
} from './helpers/kept-shared-dist.js'
import { vx } from './helpers/vx.js'
import { gitIn } from './helpers/workspace.js'

removeEach()

const text = (file: string, to: string) => writeFile(path.join(app, file), `${to}\n`)

/** Three tools that fill one committed `dist` in turn, each with a record of its own there. */
async function threeSteps(clean = ', clean: false'): Promise<void> {
  const step = (name: string, after: string): string =>
    `{ ${after} exec: { command: 'sh tool.sh ${name}', retries: 1 }, inputs: { files: ['${name}/**'] },
         outputs: { files: ['dist/**']${clean} }, cache: true }`
  await setUp(
    `{ one: ${step('lib', '')}, two: ${step('css', "dependsOn: ['one'],")}, build: ${step('types', "dependsOn: ['two'],")} }`,
  )
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
  await writeFile(
    path.join(app, 'tool.sh'),
    `[ ! -e $1/TYPO ] || exit 1
mkdir -p dist; r=dist/.rec-$1; touch $r
for f in a b c; do
  if [ ! -e $1/$f ]; then ! grep -q "^$f " $r || rm -f dist/$f.$1
  elif ! grep -qxF "$f $(cat $1/$f)" $r; then cp $1/$f dist/$f.$1; fi
done
n=$(for f in a b c; do [ ! -e $1/$f ] || echo "$f $(cat $1/$f)"; done)
[ "$n" = "$(cat $r)" ] || echo "$n" > $r
[ ! -e once-$1 ] || { rm once-$1; exit 1; }
`,
  )
  for (const dir of ['lib', 'css', 'types']) {
    await mkdir(path.join(app, dir))
    for (const f of ['a', 'b']) await text(`${dir}/${f}`, 'v1')
  }
  await run()
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'dist')
}

it(
  'a page of a last step comes back to a committed dist with its source',
  async () => {
    await threeSteps('')
    await run()
    await rm(path.join(app, 'types/b'))
    await run()
    expect(dist()).not.toContain('b.types')
    await text('types/b', 'v1')
    await text('once-types', '')
    await run()
    expect(holds('b.types')).toBe('v1')
  },
  TIMEOUT,
)

it(
  'a build that fails after the shared committed dist was deleted lays no old page beside the new ones',
  async () => {
    await threeSteps()
    await text('lib/a', 'v2')
    await run()
    await rm(path.join(app, 'dist'), { recursive: true })
    await text('types/a', 'v2')
    await text('types/TYPO', '')
    await run(1)
    await rm(path.join(app, 'types/TYPO'))
    for (let i = 0; i < 2; i++) {
      await run()
      expect(['a.lib', 'a.css', 'a.types', 'b.types'].map(holds)).toEqual(['v2', 'v1', 'v2', 'v1'])
    }
  },
  TIMEOUT,
)

// Its pages lie in the committed `dist` as they should, and the first task's
// entry holds them: with no file of its own, it was saved in no run.
it(
  'a task that finds its pages of a committed dist right is a hit from then on',
  async () => {
    const copy = (f: string) =>
      `exec: { command: 'mkdir -p dist; cmp -s src/${f} dist/${f} || cp src/${f} dist/${f}; echo ran-${f}' }, cache: true, outputs: { files: ['dist/**'] }, inputs: { files: ['src/${f}'] }`
    await setUp(`{ one: { ${copy('one')} }, build: { ${copy('two')}, dependsOn: ['one'] } }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await mkdir(path.join(app, 'dist'))
    for (const f of ['one', 'two']) await writeFile(path.join(app, 'dist', f), 'v1\n')
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    expect(await run()).not.toContain('not saved')
    expect(await run()).not.toContain('↑')
    // CONTROL: the entry with no file of its own stands for no other build.
    await rm(path.join(app, 'dist'), { recursive: true })
    await run()
    expect([dist(), holds('two')]).toEqual([['one', 'two'], 'v1'])
    await src('two', 'v2')
    await run()
    expect(holds('two')).toBe('v2')
    await src('two', 'v1')
    await run()
    expect(holds('two')).toBe('v1')
  },
  TIMEOUT,
)

it(
  'a new page of a folder two kept tasks share stays for the build after that one too',
  async () => {
    const kept = (ext: string, more: string): string =>
      task(ext, more).replaceAll('.rec-', 'dist/.rec-')
    await setUp(`{
      js: ${kept('js', "inputs: { files: ['lib/**'] },").replace('dist/.rec-js', 'dist/.rec-js lib')},
      build: ${kept('d', "dependsOn: ['js'], inputs: { files: ['src/**'] },")},
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await mkdir(path.join(app, 'lib'))
    await writeFile(path.join(app, 'lib/a'), 'v1')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await writeFile(path.join(app, 'lib/b'), 'v1')
    await run()
    gitIn(root)('stash', '-q', '-u')
    await run()
    gitIn(root)('stash', 'pop', '-q')
    await run()
    await writeFile(path.join(app, 'lib/a'), 'v2')
    await run()
    expect([holds('a.js'), holds('b.js')]).toEqual(['v2', 'v1'])
  },
  TIMEOUT,
)

for (const at of ['files', 'workspaceFiles'] as const)
  it(
    `a first task that cleans the folder leaves the pages a popped record names (outputs.${at})`,
    async () => {
      const plain = (name: string, more: string): string =>
        `{ ${more} inputs: { files: ['${name}/**'] }, exec: { command: 'mkdir -p dist && cp ${name}/x dist/${name}' }, outputs: { files: ['dist/**'] }, cache: true }`
      const tasks = `{
      first: ${plain('lib', '')},
      kept: ${task('d', "dependsOn: ['first'], inputs: { files: ['src/**'] },").replaceAll('.rec-d', 'dist/.rec-d')},
      build: ${plain('end', "dependsOn: ['kept'],")},
    }`
      await setUp(
        at === 'files'
          ? tasks
          : tasks
              .replaceAll(
                "outputs: { files: ['dist/**'",
                "outputs: { files: [], workspaceFiles: ['packages/app/dist/**'",
              )
              .replaceAll("'dist/.rec-d'", "'packages/app/dist/.rec-d'"),
      )
      await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
      for (const f of ['lib/x', 'end/x']) {
        await mkdir(path.dirname(path.join(app, f)))
        await writeFile(path.join(app, f), 'v1')
      }
      await run()
      gitIn(root)('add', '-A')
      gitIn(root)('commit', '-q', '-m', 'dist')
      await src('three', 'v1')
      await run()
      gitIn(root)('stash', '-q', '-u')
      await run()
      gitIn(root)('stash', 'pop', '-q')
      await writeFile(path.join(app, 'lib/x'), 'v2')
      await run()
      const all = ['.rec-d', 'end', 'lib', 'one.d', 'three.d', 'two.d']
      expect(dist()).toEqual(all)
      // Nor did the first one save them as its own, which its next clean takes.
      expect((await vx(root, ['run', '--force', 'packages/app#build'])).code).toBe(0)
      expect(dist()).toEqual(all)
    },
    TIMEOUT,
  )

it(
  'a source that went with the committed folder brings its page back',
  async () => {
    await setUp(
      `{ build: ${task('js', "inputs: { files: ['src/**'] },").replaceAll('.rec-', 'dist/.rec-')} }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await unlink(path.join(app, 'src/two'))
    await rm(path.join(app, 'dist'), { recursive: true })
    await run()
    expect(dist()).toEqual(['.rec-js', 'one.js'])
    await src('two', 'v1')
    await run()
    expect(dist()).toEqual(['.rec-js', 'one.js', 'two.js'])
  },
  TIMEOUT,
)

it(
  'a task that lists a folder is saved where a build before it removed a page git has',
  async () => {
    await setUp(`{
      gen: { exec: { command: 'cp src/* dist/; rm -f dist/old' }, inputs: { files: ['src/**'] },
        outputs: { files: ['dist/**'], clean: false }, cache: true },
      build: { dependsOn: ['gen'], exec: { command: 'mkdir -p gen; ls dist > gen/list' }, cache: true,
        inputs: { files: [], workspaceFiles: ['packages/app/dist/**'], tasks: [] }, outputs: { files: ['gen/**'] } },
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\ngen\n')
    await mkdir(path.join(app, 'dist'))
    for (const f of ['one', 'two', 'old']) await writeFile(path.join(app, 'dist', f), 'v1\n')
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    const said = await run()
    expect(said).toContain('it removed')
    expect(said).not.toContain('changed after its key was taken')
  },
  TIMEOUT,
)

for (const clean of ['', ', clean: false'])
  it(
    `a new page of a second step tried again is in a committed dist that was deleted${clean}`,
    async () => {
      await threeSteps(clean)
      await rm(path.join(app, 'dist'), { recursive: true })
      await text('css/c', 'v1')
      await text('once-css', '')
      await run()
      expect(dist().filter((f) => f.endsWith('.css'))).toEqual(['a.css', 'b.css', 'c.css'])
    },
    TIMEOUT,
  )

it(
  'a page of a deleted source stays away where a step fails once the shared committed dist was deleted',
  async () => {
    await threeSteps('')
    await rm(path.join(app, 'types/b'))
    await run()
    await rm(path.join(app, 'dist'), { recursive: true })
    await text('css/TYPO', '')
    await run(1)
    await rm(path.join(app, 'css/TYPO'))
    await run()
    expect(dist()).not.toContain('b.types')
    expect(['a.lib', 'a.css', 'a.types'].map(holds)).toEqual(['v1', 'v1', 'v1'])
  },
  TIMEOUT,
)

it(
  'a new page stays after two stashes when a page beside it goes',
  async () => {
    const kept = (ext: string, from: string, more = '', then = ''): string =>
      `{ ${more} inputs: { files: ['${from}/**'] }, exec: { command: 'bun inc.mjs ${ext} dist/.rec-${ext} ${from}${then}' }, outputs: { files: ['dist/**'], clean: false }, cache: true }`
    await setUp(`{
      js: ${kept('js', 'lib')},
      d: ${kept('d', 'src', "dependsOn: ['js'],")},
      build: ${kept('e', 'end', "dependsOn: ['d'],", ' && for f in dist/*.d; do cat $f > t; cat t > $f; done; rm t && test ! -e stop')},
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    for (const f of ['lib/x', 'lib/y', 'end/x']) {
      await mkdir(path.dirname(path.join(app, f)), { recursive: true })
      await writeFile(path.join(app, f), 'v1')
    }
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await writeFile(path.join(app, 'lib/y'), 'v2')
    await run()
    gitIn(root)('stash', '-q')
    await run()
    gitIn(root)('stash', 'pop', '-q')
    await src('three', 'v1')
    await run()
    gitIn(root)('stash', '-q', '-u')
    gitIn(root)('stash', 'pop', '-q')
    await unlink(path.join(app, 'src/two'))
    await src('one', 'v2')
    await run()
    expect(dist()).toEqual([
      '.rec-d',
      '.rec-e',
      '.rec-js',
      'one.d',
      'three.d',
      'x.e',
      'x.js',
      'y.js',
    ])
    // Nor is a page the build had no need to write lost for one that fails.
    await run()
    await writeFile(path.join(app, 'stop'), '')
    await run(1)
    await unlink(path.join(app, 'stop'))
    await run()
    expect([holds('one.d'), holds('three.d')]).toEqual(['v2', 'v1'])
  },
  TIMEOUT,
)

it(
  'a page of a later task stays when the first task alone is restored',
  async () => {
    const over = 'for f in dist/*.js; do cp $f t && mv t $f; done'
    await setUp(`{
      js: ${task('js', "inputs: { files: ['lib/**'] },").replace('.rec-js ', 'dist/.rec-js lib ').replace(".rec-js'", "dist/.rec-js lib'").replace(", '.rec-js'", '')},
      build: ${task('d', "dependsOn: ['js'], inputs: { files: ['src/**'] },").replace(".rec-d'", `dist/.rec-d && ${over}'`).replace(", '.rec-d'", '')},
    }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await mkdir(path.join(app, 'lib'))
    await writeFile(path.join(app, 'lib/x'), 'v1')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await src('three', 'v1')
    await run()
    const all = dist()
    expect(all).toContain('three.d')
    expect((await vx(root, ['run', 'packages/app#js'])).code).toBe(0)
    expect(dist()).toEqual(all)
    // Gone here, the record committed without it would never have it made again.
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'page')
    await run()
    expect(dist()).toEqual(all)
  },
  TIMEOUT,
)

it(
  'a page of a build thrown away between a stash and its pop is not laid again',
  async () => {
    const over = (page: string): string => `cat dist/${page} > t && cat t > dist/${page} && rm t`
    const plain = (name: string, more: string, then: string): string =>
      `{ ${more} inputs: { files: ['${name}/**'] }, exec: { command: 'mkdir -p dist && cp ${name}/x dist/${name}${then}' }, outputs: { files: ['dist/**'] }, cache: true }`
    await setUp(`{
      first: ${plain('lib', '', '')},
      mid: ${plain('mid', "dependsOn: ['first'],", ` && ${over('lib')}`)},
      build: { dependsOn: ['mid'], inputs: { files: ['src/**'] }, exec: { command: 'bun inc.mjs d dist/.rec-d && ${over('mid')}' }, outputs: { files: ['dist/**'], clean: false }, cache: true },
    }`)
    const git = gitIn(root)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    for (const f of ['lib/x', 'mid/x']) {
      await mkdir(path.dirname(path.join(app, f)))
      await writeFile(path.join(app, f), 'v1')
    }
    await run()
    git('add', '-A')
    git('commit', '-q', '-m', 'dist')
    await src('three', 'v1')
    git('add', '-A')
    git('commit', '-q', '-m', 'three')
    await run()
    await src('two', 'v2')
    await run()
    git('stash', '-q', '-u')
    await run()
    git('checkout', '-q', '.')
    git('clean', '-fdq', 'packages')
    git('stash', 'pop', '-q')
    await run()
    expect([holds('two.d'), holds('three.d')]).toEqual(['v2', 'v1'])
  },
  TIMEOUT,
)

it(
  'a new page stays when dist left git and one of its steps is not cached',
  async () => {
    await threeSteps()
    const config = path.join(app, 'vx.config.mjs')
    let n = 0
    const uncached = (await readFile(config, 'utf8')).replace(/cache: true/g, (c) =>
      ++n === 2 ? 'cache: false' : c,
    )
    await writeFile(config, uncached)
    await run()
    gitIn(root)('rm', '-q', '-r', 'packages/app/dist')
    gitIn(root)('commit', '-q', '-a', '-m', 'no dist')
    await text('css/c', 'v1')
    await run()
    await text('lib/b', 'v2')
    await run()
    expect(['b.lib', 'c.css'].map(holds)).toEqual(['v2', 'v1'])
  },
  TIMEOUT,
)

it(
  'a failed build whose command clears its committed folder costs no more builds once it is right',
  async () => {
    await setUp(`{ build: { exec: { command: 'rm -rf dist; if grep -q error src/one; then exit 1; fi; mkdir dist; cp src/* dist/; echo x >> ../../runs' },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\nruns\n')
    await run()
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await run()
    const runs = async () => (await readFile(path.join(root, 'runs'), 'utf8')).length / 2
    for (const round of [1, 2, 3]) {
      await src('one', 'error')
      expect((await vx(root, ['run', 'build', '--all'])).code).not.toBe(0)
      await src('one', `v${round + 1}`)
      const before = await runs()
      for (let i = 0; i < 3; i++) await run()
      expect((await runs()) - before).toBe(1)
    }
  },
  TIMEOUT,
)

/** Each command runs as on a worker: git's version of each committed output it is told of, then the command. */
async function elsewhere(): Promise<void> {
  await writeFile(
    path.join(root, '.vx/elsewhere.mjs'),
    `import { writeFileSync } from 'node:fs'
import { definePlugin } from '${path.resolve(import.meta.dir, '../src/index.ts')}'
export default definePlugin({ dir: '${root}', dirname: '${root}' }, {
executor: () => ({
  name: 'elsewhere',
  async execute(req) {
    for (const [file, blob] of req.committedOutputs ?? [])
    {
      const got = Bun.spawnSync(['git', 'cat-file', 'blob', blob], { cwd: req.workspaceRoot })
      if (got.exitCode !== 0) throw new Error('git holds no ' + blob)
      writeFileSync(file, got.stdout)
    }
    const p = Bun.spawn(['sh', '-c', req.command], { cwd: req.cwd, env: req.env, stdout: 'ignore', stderr: 'ignore' })
    return { exitCode: await p.exited, durationMs: 1, stdout: '', stderr: '', violations: [] }
  },
}),
})
`,
  )
  await writeFile(
    path.join(root, '.vx/workspace.mjs'),
    `import elsewhere from './elsewhere.mjs'
export default { plugins: [elsewhere], run: { rules: { exclusiveOutputs: false } } }`,
  )
}

it(
  "a page of an earlier step is not git's version again for a step that runs elsewhere",
  async () => {
    await setUp('{}')
    await elsewhere()
    const kept = (ext: string, from: string, more: string): string =>
      `{ ${more} inputs: { files: ['${from}/**'] }, exec: { command: 'bun inc.mjs ${ext} dist/.rec-${ext} ${from}' }, outputs: { files: ['dist/**'], clean: false }, cache: true }`
    await writeFile(
      path.join(app, 'vx.config.mjs'),
      `export default { tasks: { js: ${kept('js', 'lib', '')}, build: ${kept('d', 'src', "dependsOn: ['js'],")} } }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await mkdir(path.join(app, 'lib'))
    for (const f of ['x', 'y']) await text(`lib/${f}`, 'v1')
    const git = gitIn(root)
    await run()
    git('add', '-A')
    git('commit', '-q', '-m', 'dist')
    await text('lib/y', 'v2')
    await run()
    git('stash', '-q', '-u')
    await run()
    git('stash', 'pop', '-q')
    await text('lib/y', 'v3')
    await run()
    expect(holds('y.js')).toBe('v3')
  },
  TIMEOUT,
)

it(
  'a step that runs elsewhere is told of no version git does not hold',
  async () => {
    await setUp(
      `{ build: ${task('js', "inputs: { files: ['src/**'] },").replaceAll('.rec-', 'dist/.rec-')} }`,
    )
    await elsewhere()
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    const git = gitIn(root)
    const popped = async (): Promise<void> => {
      git('stash', '-q', '-u')
      await run()
      git('stash', 'pop', '-q')
    }
    await run()
    git('add', '-A')
    git('commit', '-q', '-m', 'dist')
    await src('two', 'v2')
    await run()
    await popped()
    await unlink(path.join(app, 'src/two'))
    await run()
    await popped()
    await run()
    await run()
    expect(dist()).toEqual(['.rec-js', 'one.js'])
  },
  TIMEOUT,
)

it(
  'a step that runs elsewhere starts from pages and a record of one build',
  async () => {
    await setUp(
      `{ build: ${task('js', "inputs: { files: ['src/**'] },").replaceAll('.rec-', 'dist/.rec-')} }`,
    )
    await elsewhere()
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    const git = gitIn(root)
    await run()
    git('add', '-A')
    git('commit', '-q', '-m', 'dist')
    await src('one', 'v2')
    await run()
    git('stash', '-q')
    await run()
    git('stash', 'pop', '-q')
    await src('two', 'v2')
    await run()
    await src('one', 'v3')
    await run()
    expect(await readFile(path.join(app, 'dist/one.js'), 'utf8')).toContain('v3')
    expect(await readFile(path.join(app, 'dist/two.js'), 'utf8')).toContain('v2')
  },
  TIMEOUT,
)

it("the kept start of a file is no edit where it holds git's own bytes", async () => {
  await setUp('{}')
  const file = path.join(root, 'page')
  const oid = (): string => gitIn(root)('hash-object', file).trim()
  const memo = { hashFile: async (f: string) => gitIn(root)('hash-object', f).trim() }
  // As git's listing leaves a file it wrote a moment ago: not named, not vouched for.
  const git = { stagedOids: new Map(), cleanAtListing: () => undefined }
  const args = { run: { workspaceRoot: root, cache: { memo }, gitFilesCache: git } }
  await writeFile(file, 'page')
  await ownStart(args as never, file, lstatSync(file), undefined, new Map())
  const dir = path.join(root, '.vx/cache/committed')
  const kept = path.join(
    dir,
    readdirSync(dir).find((f) => f.endsWith('.start'))!,
  )
  expect(await keptIsGits(args as never, file, oid())).toBe(true)
  await writeFile(kept, 'typed')
  expect(await keptIsGits(args as never, file, oid())).toBe(false)
})

const G = (...args: string[]) => gitIn(root)(...args)
const commit = (what: string): void => {
  G('add', '-A')
  G('commit', '-q', '-m', what)
}

/** A tool that goes by its record, over a committed `dist` cleared before each build. */
async function cleared(): Promise<void> {
  await setUp(
    `{ build: ${task('js', "inputs: { files: ['src/**'] },").replace(', clean: false', '')} }`,
  )
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
  await run()
  commit('dist')
}

// Git's older record names no page of the new source: kept as a user's, it said
// the page was built, and the clear had taken it.
it.each([
  ['its commit is undone', () => commit('three'), () => G('reset', '-q', 'HEAD~1')],
  [
    'it is unstaged and another source edited',
    () => G('add', '-A'),
    () => {
      G('reset', '-q')
      return src('one', 'v2')
    },
  ],
])(
  'the page of a new source is there after %s',
  async (_, take, undo) => {
    await cleared()
    await src('three', 'v1')
    await run()
    take()
    await run()
    await undo()
    for (let i = 0; i < 2; i++) {
      await run()
      expect(dist()).toEqual(['one.js', 'three.js', 'two.js'])
    }
  },
  TIMEOUT,
)

it(
  'a page deleted with its source comes back with the source',
  async () => {
    await cleared()
    await rm(path.join(app, 'src/two'))
    await rm(path.join(app, 'dist/two.js'))
    await run()
    G('checkout', '-q', '--', 'packages/app/src/two')
    for (let i = 0; i < 2; i++) {
      await run()
      expect(dist()).toEqual(['one.js', 'two.js'])
    }
  },
  TIMEOUT,
)

it(
  'a page of a source deleted as another comes back is in no entry',
  async () => {
    await cleared()
    await src('three', 'v1')
    await run()
    await rm(path.join(app, 'src/two'))
    await rm(path.join(app, 'dist/two.js'))
    await run()
    await rm(path.join(app, 'src/three'))
    G('checkout', '-q', '--', 'packages/app/src/two')
    // A tool that never removes a page, as `tsc`.
    await writeFile(
      path.join(app, 'inc.mjs'),
      (await readFile(path.join(app, 'inc.mjs'), 'utf8')).replace(
        /^for \(const f of Object.*$/m,
        '',
      ),
    )
    expect(await run()).toContain('not saved')
    await run()
    expect(dist()).toEqual(['one.js', 'two.js'])
  },
  TIMEOUT,
)

it.each([1, 2])(
  'a line typed in a committed page the task goes on from stays once %d commits are undone',
  async (undone) => {
    await setUp(
      `{ build: { exec: { command: 'mkdir -p dist; touch dist/page; grep -v ^made dist/page > t; echo made $(cat src/one) >> t; cat t > dist/page; rm t' },
         inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    commit('dist')
    await run()
    await text('dist/page', 'typed\nmade v1')
    await run()
    commit('1')
    await src('one', 'v2')
    await run()
    commit('2')
    await run()
    G('reset', '-q', `HEAD~${undone}`)
    for (const v of ['v2', 'v3']) {
      await src('one', v)
      await run()
      expect(holds('page')).toBe(`typed\nmade ${v}`)
    }
  },
  TIMEOUT,
)

it(
  'the page of a new source stays beside one whose deletion is not committed',
  async () => {
    await cleared()
    await src('three', 'v1')
    await run()
    await rm(path.join(app, 'src/two'))
    await run()
    await src('one', 'v2')
    G('add', '-A')
    await run()
    await run()
    G('reset', '-q')
    for (let i = 0; i < 2; i++) {
      await run()
      expect(dist()).toEqual(['one.js', 'three.js'])
    }
  },
  TIMEOUT,
)

it(
  'text typed in a committed page stays after its commit is undone',
  async () => {
    await setUp(
      `{ build: { exec: { command: 'mkdir -p dist; [ -e dist/page ] || echo made > dist/page; cat src/one > dist/one' },
         inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    commit('dist')
    await run()
    await text('dist/page', 'typed')
    commit('typed')
    await run()
    G('reset', '-q', 'HEAD~1')
    for (const v of ['v2', 'v3']) {
      await src('one', v)
      await run()
      expect(holds('page')).toBe('typed')
    }
  },
  TIMEOUT,
)

it(
  'a kept dist deleted after a full rebuild comes back with its pages',
  async () => {
    await setUp(`{ build: ${task('js', "inputs: { files: ['src/**'] },")} }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    commit('dist')
    await rm(path.join(app, 'dist'), { recursive: true })
    await unlink(path.join(app, '.rec-js'))
    expect((await vx(root, ['run', 'build', '--all', '--force'])).code).toBe(0)
    await src('one', 'v2')
    await run()
    await rm(path.join(app, 'dist'), { recursive: true })
    for (let i = 0; i < 2; i++) {
      await run()
      expect(dist()).toEqual(['one.js', 'two.js'])
    }
  },
  TIMEOUT,
)

it(
  'a build that fails at once leaves no page of a source deleted before',
  async () => {
    await cleared()
    await rm(path.join(app, 'src/two'))
    await run()
    expect(dist()).toEqual(['one.js'])
    await writeFile(path.join(app, 'inc.mjs'), 'process.exit(1)\n')
    await src('one', 'v2')
    await run(1)
    expect(dist()).toEqual(['one.js'])
  },
  TIMEOUT,
)

it(
  'a page saved by hand in a kept dist, with builds not committed, costs one build',
  async () => {
    await setUp(`{ build: ${task('js', "inputs: { files: ['src/**'] },")} }`)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    await run()
    await text('dist/hand', 'v1')
    commit('dist')
    await src('one', 'v2')
    await run()
    await run()
    for (const v of ['v2', 'v3']) {
      await text('dist/hand', v)
      await run()
      expect(await run()).toContain('local 1✓')
      expect(holds('hand')).toBe(v)
    }
  },
  TIMEOUT,
)
