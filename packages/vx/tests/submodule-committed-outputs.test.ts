// A file a submodule commits under a task's outputs is the user's: no clean
// deletes it and no hit writes over it, whichever way the run was asked for.
// And what git does inside a submodule while a build reads it.
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { writeLocalWorkspace } from './helpers/local-workspace.js'
import { vxSync } from './helpers/vx.js'
import { git, gitInit } from './helpers/workspace.js'

const TIMEOUT = 60_000
let root: string
const at = (rel: string): string => path.join(root, rel)
const read = (rel: string): Promise<string> => readFile(at(rel), 'utf8')
const run = (...args: string[]): string => {
  const r = vxSync(root, ['run', ...args])
  expect(r.code, r.out).toBe(0)
  return r.out
}

/** A repository at `rel`, holding `files`, that the outer one lists as a gitlink. */
async function repoAt(rel: string, files: Record<string, string>): Promise<void> {
  for (const [f, text] of Object.entries(files)) await Bun.write(at(`${rel}/${f}`), text)
  gitInit(at(rel))
  git(at(rel), 'add', '-A')
  git(at(rel), 'commit', '-q', '-m', 'sub')
}
async function commitAll(): Promise<void> {
  await writeLocalWorkspace(root)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'outer')
}
const task = (command: string, outputs: string): string =>
  `export default { tasks: { build: { exec: { command: '${command}' },
     inputs: { files: ['src/**'] }, outputs: ${outputs}, cache: true } } }`

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'vx-submodule-outputs-'))
  await Bun.write(at('package.json'), '{"name":"r","private":true,"workspaces":["packages/**"]}')
  await Bun.write(at('.gitignore'), '.vx/cache/\n')
  gitInit(root)
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const pkg = {
  'package.json': '{"name":"a"}',
  'src/x': 'x\n',
  'dist/logo.txt': 'logo\n',
  'vx.config.mjs': task('mkdir -p dist && cp src/x dist/x', `{ files: ['dist/**'] }`),
}
for (const [what, repo, dir] of [
  ['the package is the submodule', 'packages/a', ''],
  ['the submodule holds the package', 'packages/sub', 'a/'],
] as const)
  it(
    `a run of one package keeps the file its submodule commits: ${what}`,
    async () => {
      await repoAt(
        repo,
        Object.fromEntries(Object.entries(pkg).map(([f, text]) => [`${dir}${f}`, text])),
      )
      await commitAll()
      const logo = `${repo}/${dir}dist/logo.txt`
      run('build', '--all')
      expect(run('a#build')).toMatch(/local 1✓/)
      await Bun.write(at(logo), 'mine\n')
      await Bun.write(at(`${repo}/${dir}src/x`), 'y\n')
      expect(run('a#build')).toMatch(/local 1↑/)
      expect(await read(logo)).toBe('mine\n')
      expect(run('build', '--all')).toMatch(/local 1✓/)
    },
    TIMEOUT,
  )

it(
  'a build in a commit hook keeps the file a submodule commits',
  async () => {
    await repoAt('packages/a', pkg)
    await commitAll()
    await Bun.write(at('packages/a/dist/logo.txt'), 'mine\n')
    await Bun.write(at('packages/a/src/x'), 'y\n')
    // What `git commit -a` starts its hooks with.
    const r = vxSync(root, ['run', 'build', '--all'], { env: { GIT_INDEX_FILE: at('.git/index') } })
    expect(r.code, r.out).toBe(0)
    expect(await read('packages/a/dist/x')).toBe('y\n')
    expect(await read('packages/a/dist/logo.txt')).toBe('mine\n')
  },
  TIMEOUT,
)

for (const [what, repo, glob] of [
  ['the submodule', 'docs', 'docs/api/**'],
  ['a folder above the submodule', 'docs/sdk', 'docs/**'],
  ['a submodule in a submodule', 'docs/in/sdk', 'docs/**'],
] as const)
  it(
    `a hit never writes over a file under a root output in ${what}`,
    async () => {
      const page = `${repo}/api/page.md`
      await repoAt(repo, { 'api/page.md': 'one\n' })
      if (repo === 'docs/in/sdk') await repoAt('docs/in', { note: 'n' })
      const up = '../../'
      const command = `(head -n 1 ${up}${page}; cat src/x) > src/.t && cat src/.t > ${up}${page} && rm src/.t`
      await Bun.write(at('packages/a/package.json'), '{"name":"a"}')
      await Bun.write(at('packages/a/src/x'), 'x\n')
      await Bun.write(
        at('packages/a/vx.config.mjs'),
        task(command, `{ files: [], workspaceFiles: ['${glob}'] }`),
      )
      await commitAll()
      run('a#build')
      run('a#build')
      expect(run('a#build')).toMatch(/local 1✓/)
      await Bun.write(at(page), 'committed\nx\n')
      git(at(repo), 'commit', '-qam', 'newer')
      run('a#build')
      expect(await read(page)).toBe('committed\nx\n')
      await Bun.write(at(page), 'by hand\nx\n')
      run('a#build')
      expect(await read(page)).toBe('by hand\nx\n')
      expect(run('a#build')).toMatch(/local 1✓/)
    },
    TIMEOUT,
  )

/** The submodule package `a`, whose branch `other` adds a page to its `dist`. */
async function withBranch(command: string, more = ''): Promise<void> {
  const config = pkg['vx.config.mjs']
    .replace('mkdir -p dist && cp src/x dist/x', command)
    .replace('exec: {', `${more} exec: { retries: 1,`)
  await repoAt('packages/a', { ...pkg, 'vx.config.mjs': config, 'dist/x': 'x\n' })
  const a = at('packages/a')
  git(a, 'checkout', '-q', '-b', 'other')
  await Bun.write(at('packages/a/dist/new.txt'), 'new\n')
  git(a, 'add', '-A')
  git(a, 'commit', '-q', '-m', 'page')
  git(a, 'checkout', '-q', '-')
}

it(
  'a page git brings into a submodule while its task waits stays',
  async () => {
    await withBranch('cp src/x dist/x', `dependsOn: ['b#build'],`)
    await Bun.write(at('packages/b/package.json'), '{"name":"b"}')
    await Bun.write(
      at('packages/b/vx.config.mjs'),
      `export default { tasks: { build: { exec: { command: 'git -C ../a merge -q other' } } } }`,
    )
    await commitAll()
    await Bun.write(at('packages/a/src/x'), 'y\n')
    run('build', '--all')
    expect(await read('packages/a/dist/new.txt')).toBe('new\n')
    expect(await read('packages/a/dist/x')).toBe('y\n')
  },
  TIMEOUT,
)

it(
  'a page git brings into a submodule during a failed attempt stays',
  async () => {
    await withBranch(
      'cp src/x dist/x; if [ ! -e ../../tried ]; then touch ../../tried; git merge -q other; exit 1; fi',
    )
    await commitAll()
    await Bun.write(at('packages/a/src/x'), 'y\n')
    // As for any package: a retry would undo what git brought.
    const r = vxSync(root, ['run', 'a#build'])
    expect(r.out).toContain('is not retried: git changed packages/a/dist/new.txt')
    expect(await read('packages/a/dist/new.txt')).toBe('new\n')
    run('a#build')
    expect(await read('packages/a/dist/new.txt')).toBe('new\n')
    expect(await read('packages/a/dist/x')).toBe('y\n')
  },
  TIMEOUT,
)

it(
  "git's old page, laid over the build's in a submodule, is not saved",
  async () => {
    await withBranch(
      'cp src/x dist/x; if [ ! -e ../../tried ]; then touch ../../tried; git checkout -q -- dist; fi',
    )
    await commitAll()
    await Bun.write(at('packages/a/src/x'), 'y\n')
    expect(run('a#build')).toMatch(/1 not saved/)
    run('a#build')
    expect(await read('packages/a/dist/x')).toBe('y\n')
  },
  TIMEOUT,
)

for (const [what, repo, page] of [
  ['a package', 'packages/a', 'dist/x'],
  ['a root output', 'docs', 'api.md'],
  ["a package's own folder", 'packages/a/docs', 'api.md'],
] as const)
  it(
    `another branch's page, taken over the build's in a submodule under ${what}, is not saved`,
    async () => {
      const command = `cp src/x ../../${repo}/${page}; if [ ! -e ../../tried ]; then touch ../../tried; git -C ../../${repo} checkout -q other -- ${page}; fi`
      const outputs = {
        'packages/a': `{ files: ['dist/**'] }`,
        'packages/a/docs': `{ files: ['docs/**'] }`,
        docs: `{ files: [], workspaceFiles: ['docs/**'] }`,
      }[repo]
      const a = { ...pkg, 'vx.config.mjs': task(command, outputs) }
      if (repo === 'packages/a') await repoAt(repo, { ...a, [page]: 'other\n' })
      else {
        await repoAt(repo, { [page]: 'other\n' })
        for (const [f, text] of Object.entries(a)) await Bun.write(at(`packages/a/${f}`), text)
      }
      git(at(repo), 'branch', 'other')
      await Bun.write(at(`${repo}/${page}`), 'x\n')
      git(at(repo), 'commit', '-q', '-am', 'mine')
      await commitAll()
      await Bun.write(at('packages/a/src/x'), 'y\n')
      expect(run('a#build')).toMatch(/1 not saved/)
      expect(await read(`${repo}/${page}`)).toBe('other\n')
      // The same work again: nothing of that build may answer it.
      git(at(repo), 'checkout', '-q', 'HEAD', '--', page)
      run('a#build')
      expect(await read(`${repo}/${page}`)).toBe('y\n')
    },
    TIMEOUT,
  )

it(
  "git's old page, laid over the build's under a root output in a submodule, is not saved",
  async () => {
    await repoAt('docs', { 'api.md': 'x\n' })
    await Bun.write(at('packages/a/package.json'), '{"name":"a"}')
    await Bun.write(at('packages/a/src/x'), 'x\n')
    await Bun.write(
      at('packages/a/vx.config.mjs'),
      task(
        'cp src/x ../../docs/api.md; if [ ! -e ../../tried ]; then touch ../../tried; git -C ../../docs checkout -q -- .; fi',
        `{ files: [], workspaceFiles: ['docs/**'] }`,
      ),
    )
    await commitAll()
    await Bun.write(at('packages/a/src/x'), 'y\n')
    expect(run('a#build')).toMatch(/1 not saved/)
    run('a#build')
    expect(await read('docs/api.md')).toBe('y\n')
  },
  TIMEOUT,
)

it(
  'a page staged in a submodule during a failed attempt stays',
  async () => {
    await withBranch(
      'cp src/x dist/x; if [ ! -e ../../tried ]; then touch ../../tried; echo mine > dist/mine; git add dist/mine; exit 1; fi',
    )
    await commitAll()
    await Bun.write(at('packages/a/src/x'), 'y\n')
    run('a#build')
    expect(await read('packages/a/dist/mine')).toBe('mine\n')
  },
  TIMEOUT,
)

it(
  'a package in a submodule that writes root outputs is tried again after a git status there',
  async () => {
    const config = task(
      'cp src/x ../../docs/api.md; if [ ! -e ../../tried ]; then touch ../../tried; touch src/x; sleep 1.1; git add src/x; exit 1; fi',
      `{ files: [], workspaceFiles: ['docs/**'] }`,
    ).replace('exec: {', 'exec: { retries: 1,')
    await repoAt('packages/a', { ...pkg, 'vx.config.mjs': config })
    await Bun.write(at('docs/api.md'), 'x\n')
    await commitAll()
    await Bun.write(at('packages/a/src/x'), 'y\n')
    expect(run('a#build')).not.toContain('is not retried')
    expect(await read('docs/api.md')).toBe('y\n')
  },
  TIMEOUT,
)

// The command stands in for the person who runs git in the submodule meanwhile.
for (const [what, away, back] of [
  ['a branch switched and back', 'git switch -q feature', 'git switch -q -'],
  ['a stash popped and put back', 'git stash pop -q', 'git stash -qu'],
] as const)
  it(
    `a build that read the files of ${what} inside a submodule is not saved`,
    async () => {
      const command = `mkdir -p dist; if [ -f .git/go ]; then ${away}; cat src/*.txt > dist/o; ${back}; else cat src/*.txt > dist/o; fi`
      await repoAt('packages/a', {
        'package.json': '{"name":"a"}',
        '.gitignore': 'dist/\n',
        'src/a.txt': 'one\n',
        'vx.config.mjs': task(command, `{ files: ['dist/**'] }`),
      })
      const sub = at('packages/a')
      git(sub, 'switch', '-q', '-c', 'feature')
      await Bun.write(at('packages/a/src/b.txt'), 'theirs\n')
      git(sub, 'add', '-A')
      git(sub, 'commit', '-q', '-m', 'feature')
      git(sub, 'switch', '-q', '-')
      await Bun.write(at('packages/a/src/b.txt'), 'theirs\n')
      git(sub, 'stash', '-qu')
      await commitAll()
      await Bun.write(at('packages/a/.git/go'), '')
      // Past the moment in which a move may be one from before the run.
      await Bun.sleep(100)
      expect(run('a#build')).toContain('not saved')
      await rm(at('packages/a/.git/go'))
      expect(run('a#build')).toMatch(/local 1↑/)
      expect(await read('packages/a/dist/o')).toBe('one\n')
      expect(run('a#build')).toMatch(/local 1✓/)
    },
    TIMEOUT,
  )

/** A submodule at `rel` whose branch `feature` has one file more. */
async function subWithFeature(rel: string): Promise<void> {
  await repoAt(rel, { 'src/a.txt': 'one\n' })
  git(at(rel), 'switch', '-q', '-c', 'feature')
  await Bun.write(at(`${rel}/src/b.txt`), 'theirs\n')
  git(at(rel), 'add', '-A')
  git(at(rel), 'commit', '-q', '-m', 'feature')
  git(at(rel), 'switch', '-q', '-')
}
const away = (rel: string): string =>
  `git -C ${rel} switch -q feature; cat ${rel}/src/*.txt > dist/o; git -C ${rel} switch -q -`

it(
  'a branch switched and back is seen in a submodule below a package whose own folder moved too',
  async () => {
    await subWithFeature('packages/a/vendor/ui')
    await Bun.write(at('packages/a/package.json'), '{"name":"a"}')
    await Bun.write(at('.gitignore'), '.vx/cache/\ndist/\n')
    await Bun.write(
      at('packages/a/vx.config.mjs'),
      `export default { tasks: { build: { exec: { command: 'mkdir -p dist; ${away('vendor/ui')}' },
         inputs: { files: ['**'] }, outputs: { files: ['dist/**'] }, cache: true } } }`,
    )
    await commitAll()
    await Bun.sleep(100)
    expect(run('a#build')).toContain('not saved')
  },
  TIMEOUT,
)
