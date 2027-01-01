// Ways the key of a cached task held less, or more, than the files it reads.

import { mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { addProject, git, gitInitCommit, makeWorkspace } from './helpers/workspace.js'
import { vxSync } from './helpers/vx.js'
import { warnOnMove } from './helpers/warn-on-move.js'

warnOnMove()

const TIMEOUT = 60_000
let root = ''
afterEach(async () => {
  if (root !== '') await rm(root, { recursive: true, force: true })
  root = ''
})

const vx = (...args: string[]) => {
  const r = vxSync(root, args[0] === 'run' ? [...args, '--all'] : args)
  if (r.code !== 0) throw new Error(r.text)
  return r.text
}
const text = (rel: string) => readFile(path.join(root, rel), 'utf8')
const put = (rel: string, body: string | Uint8Array) => writeFile(path.join(root, rel), body)
const built = () => text('packages/app/dist/out.txt')
const runs = async () => (await text('ran.log')).split('\n').length - 1

const task = (command: string, inputs = `files: ['src/**']`) =>
  `export default { tasks: { build: {
    exec: { command: ${JSON.stringify(`echo ran >> ../../ran.log && ${command}`)} },
    inputs: { ${inputs} }, outputs: { files: ['dist/**'] }, cache: true,
  } } }\n`
const CONCAT = 'mkdir -p dist && cat src/*.txt > dist/out.txt'

async function workspace(config: string, files: Record<string, string> = {}): Promise<void> {
  root = await makeWorkspace({ prefix: 'vx-key-gaps-' })
  await addProject(root, 'app', { config, files: { 'src/a.txt': 'one\n', ...files } })
  await put('.gitignore', '.vx/cache\nran.log\ndist/\n*.log\n')
}

describe('git moves the files while a task reads them, and puts them back', () => {
  // Nothing of the other branch is left to see but its folder's change time,
  // and that build was saved as this branch's.
  it(
    'a switch to another branch and back saves nothing',
    async () => {
      await workspace(
        task(`if test -e ../../go.log; then git checkout -q other; fi && ${CONCAT} &&
          if test -e ../../go.log; then rm ../../go.log && git checkout -q -; fi`),
      )
      gitInitCommit(root)
      vx('lock')
      git(root, 'add', '-A')
      git(root, 'commit', '-qm', 'lock')
      git(root, 'checkout', '-q', '-b', 'other')
      await put('packages/app/src/b.txt', 'theirs\n')
      git(root, 'add', '-A')
      git(root, 'commit', '-qm', 'theirs')
      git(root, 'checkout', '-q', '-')
      await put('go.log', '')
      vx('run', 'build')
      expect(await built()).toBe('one\ntheirs\n')
      vx('run', 'build')
      expect(await built()).toBe('one\n')
    },
    TIMEOUT,
  )

  it(
    'a stash and its pop save nothing',
    async () => {
      await workspace(
        task(`if test -e ../../go.log; then git stash -qu; fi && ${CONCAT} &&
          if test -e ../../go.log; then rm ../../go.log && git stash pop -q; fi`),
        { 'src/b.txt': 'dropped\n' },
      )
      gitInitCommit(root)
      vx('lock')
      git(root, 'add', '-A')
      git(root, 'commit', '-qm', 'lock')
      await rm(path.join(root, 'packages/app/src/b.txt'))
      await put('go.log', '')
      vx('run', 'build')
      expect(await built()).toBe('one\ndropped\n')
      vx('run', 'build')
      expect(await built()).toBe('one\n')
    },
    TIMEOUT,
  )
})

// `git status` also reads every submodule and HEAD's tree. Where it failed the
// new files were left out, and the build from before them came back.
it(
  'a new file is read where git can list the files but git status fails',
  async () => {
    await workspace(task(CONCAT))
    gitInitCommit(root)
    vx('run', 'build')
    vx('run', 'build')
    expect(await built()).toBe('one\n')
    git(root, 'config', 'status.showUntrackedFiles', 'off')
    await put('packages/app/src/b.txt', 'two\n')
    vx('run', 'build')
    expect(await built()).toBe('one\ntwo\n')
  },
  TIMEOUT,
)

// `gen/*.ts` names ignored files, and vx keyed every ignored file of `gen/`.
it(
  'an ignored file no glob names stays out of the key',
  async () => {
    await workspace(
      task('mkdir -p dist && cat gen/*.ts > dist/out.txt', `files: ['**', 'gen/*.ts']`),
      {
        'gen/api.ts': 'one\n',
        'gen/run.log': '1\n',
      },
    )
    await put('.gitignore', '.vx/cache\nran.log\ndist/\ngen/\n')
    gitInitCommit(root)
    vx('run', 'build')
    vx('run', 'build')
    const settled = await runs()
    await put('packages/app/gen/run.log', '2\n')
    vx('run', 'build')
    expect(await runs()).toBe(settled)
    await put('packages/app/gen/api.ts', 'two\n')
    vx('run', 'build')
    expect(await built()).toBe('two\n')
  },
  TIMEOUT,
)

// A cached run asked again, in a slower way, for each shared file git lists nothing for.
it(
  'a shared file that is absent or ignored is keyed as what it is',
  async () => {
    await workspace(
      task(
        'mkdir -p dist && cat ../../shared.local > dist/out.txt || true',
        `files: [], workspaceFiles: ['shared.local']`,
      ),
    )
    await put('.gitignore', '.vx/cache\nran.log\ndist/\n*.local\n')
    gitInitCommit(root)
    vx('run', 'build')
    expect(await built()).toBe('')
    await put('shared.local', 'one\n')
    vx('run', 'build')
    expect(await built()).toBe('one\n')
    await put('shared.local', 'two\n')
    vx('run', 'build')
    expect(await built()).toBe('two\n')
    const settled = await runs()
    vx('run', 'build')
    expect(await runs()).toBe(settled)
    await rm(path.join(root, 'shared.local'))
    vx('run', 'build')
    expect(await built()).toBe('')
  },
  TIMEOUT,
)

// The re-check before a save asked by time first, so an edit stamped after the
// clock went back looked older than the key and was saved under it.
it(
  'an edit made after the clock was set back mid-run is seen',
  async () => {
    await workspace(
      task(CONCAT, `files: ['src/**']`).replace('inputs:', `dependsOn: ['lib#gen'], inputs:`),
    )
    await addProject(root, 'lib', {
      config: `export default { tasks: { gen: { exec: { command:
        'if test -e ../../go.log; then sleep 0.3 && touch ../../stepped.log && sleep 0.3 && echo two > ../app/src/a.txt; fi'
      } } } }\n`,
    })
    gitInitCommit(root)
    // Ten seconds ahead of the disk's clock until the step.
    const clock = path.join(root, 'clock.log')
    await writeFile(
      clock,
      `const { existsSync } = require('node:fs'); const real = Date.now;
       Date.now = () => real() + (existsSync(${JSON.stringify(path.join(root, 'stepped.log'))}) ? 0 : 10_000)\n`,
    )
    vx('lock')
    await put('go.log', '')
    const r = vxSync(root, ['run', 'build', '--all'], {
      env: { BUN_OPTIONS: `--preload ${clock}` },
    })
    expect(r.code).toBe(0)
    expect(await built()).toBe('two\n')
    await rm(path.join(root, 'go.log'))
    await put('packages/app/src/a.txt', 'one\n')
    vx('run', 'build')
    expect(await built()).toBe('one\n')
  },
  TIMEOUT,
)

// Its folder of files is keyed through the link; each was called ignored.
it(
  'files behind a linked input folder are not called git-ignored',
  async () => {
    await workspace(task('mkdir -p dist && cat cfg/*.txt > dist/out.txt', `files: ['cfg/*.txt']`), {
      'src/keep.txt': '',
    })
    await mkdir(path.join(root, 'shared'))
    await put('shared/f.txt', 'one\n')
    await symlink('../../shared', path.join(root, 'packages/app/cfg'))
    gitInitCommit(root)
    expect(vx('run', 'build')).not.toContain('git-ignored')
    await put('shared/f.txt', 'two\n')
    vx('run', 'build')
    expect(await built()).toBe('two\n')
  },
  TIMEOUT,
)

// `node` was saved while `web` had made its folder and written nothing there.
it(
  'a task beside a folder another one writes is up to date after both ran',
  async () => {
    const out = (name: string, command: string, outputs: string) =>
      `${name}: { exec: { command: ${JSON.stringify(command)} }, inputs: { files: ['src/**'] },
        outputs: { files: [], workspaceFiles: ${outputs} }, cache: true }`
    await workspace(`export default { tasks: {
      ${out('web', 'mkdir -p ../../q/web && sleep 1 && echo w > ../../q/web/w', `['q/web/**']`)},
      ${out('node', 'mkdir -p ../../q && sleep 0.4 && echo n > ../../q/n', `['q/**', '!q/web/**']`)},
    } }\n`)
    await put('.gitignore', '.vx/cache\nq/\n')
    gitInitCommit(root)
    vx('run', 'web', 'node')
    vx('run', 'web', 'node')
    expect(vx('run', 'web', 'node')).toMatch(/local 2✓\s/)
  },
  TIMEOUT,
)

// NFS keeps a removed file a program holds open under this name; no one can
// remove it, and every build failed until the program ended. A libfuse disk
// (sshfs) does the same under its own.
it.each(['.nfs000000000000012100000009', '.fuse_hidden0000001200000009'])(
  'what the disk keeps of an open output (%s) is not cleared or saved',
  async (name) => {
    await workspace(task(CONCAT))
    gitInitCommit(root)
    vx('run', 'build')
    const kept = `packages/app/dist/${name}`
    await put(kept, 'held')
    await put('packages/app/src/a.txt', 'two\n')
    vx('run', 'build')
    expect(await built()).toBe('two\n')
    expect(await text(kept)).toBe('held')
    await rm(path.join(root, 'packages/app/dist'), { recursive: true })
    vx('run', 'build')
    expect(await readdir(path.join(root, 'packages/app/dist'))).toEqual(['out.txt'])
    // Nor is it what a build that wrote nothing made.
    await put(kept, 'held')
    await put(
      'packages/app/vx.config.mjs',
      task('true').replace('export default {', "export default { name: 'app',"),
    )
    vx('lock')
    expect(() => vx('run', 'build')).toThrow('dist/**')
  },
  TIMEOUT,
)
