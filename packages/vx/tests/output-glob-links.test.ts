// Edge cases where what the output walk takes, what the clean deletes and
// what the temp sweep touches disagreed with the rules they share: project
// boundaries are hard, links out of the project are never followed for a
// delete, and a committed file is never deleted.

import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { cleanOutputs, resolveOutputs } from '../src/cache/inputs.js'
import { relPosix } from '../src/util/index.js'
import { run } from './helpers/orchestrator.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
function tmp(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), 'vx-glob-links-'))
  made.push(d)
  return d
}

it("a link at an output's head into a nested project is refused, its files kept", async () => {
  // The walk follows a head link that stays in the project (X-88), but the
  // nested-project filter read the lexical `docs/...`: the clean deleted the
  // site's untracked build and the save packed it into the parent's entry.
  // Saving nothing instead let a hit call the task done with its output
  // missing, so the link is refused.
  const d = tmp()
  mkdirSync(path.join(d, 'packages/site/dist'), { recursive: true })
  writeFileSync(path.join(d, 'packages/site/dist/index.html'), 'x')
  symlinkSync('packages/site/dist', path.join(d, 'docs'))
  const args = {
    projectDir: d,
    outputs: ['docs/**'],
    nestedProjectDirs: [path.join(d, 'packages/site')],
  }
  await expect(resolveOutputs(args)).rejects.toThrow('in the nested project')
  await expect(cleanOutputs({ ...args, committed: () => false })).rejects.toThrow(
    'in the nested project',
  )
  expect(existsSync(path.join(d, 'packages/site/dist/index.html'))).toBe(true)
})

it('the restore-temp sweep never reaches through a link out of the project', async () => {
  // It ran before the link refusal, so a file named like a temp outside the
  // project was gone before the clean refused the link.
  const d = tmp()
  const outside = tmp()
  writeFileSync(path.join(outside, '.vx-tmp-zzzzz-1'), 'theirs')
  symlinkSync(outside, path.join(d, 'out'))
  await cleanOutputs({
    projectDir: d,
    outputs: ['out/a.txt'],
    nestedProjectDirs: [],
    committed: () => false,
  }).catch(() => undefined)
  expect(existsSync(path.join(outside, '.vx-tmp-zzzzz-1'))).toBe(true)
})

it('the restore-temp sweep spares a committed file named like a temp', async () => {
  const d = tmp()
  mkdirSync(path.join(d, 'out'))
  writeFileSync(path.join(d, 'out/.vx-tmp-zzzzz-1'), 'mine')
  await cleanOutputs({
    projectDir: d,
    outputs: ['out/a.txt'],
    nestedProjectDirs: [],
    committed: () => true,
  })
  expect(existsSync(path.join(d, 'out/.vx-tmp-zzzzz-1'))).toBe(true)
})

it('a linked output head is walked the same beside a ** glob', async () => {
  // A leading `**` turns the list into one walk that does not follow links,
  // so `dist -> build` beside `**/*.tsbuildinfo` saved an empty entry.
  const d = tmp()
  mkdirSync(path.join(d, 'build'))
  writeFileSync(path.join(d, 'build/a.js'), 'x')
  symlinkSync('build', path.join(d, 'dist'))
  const rel = (fs: string[]) => fs.map((f) => relPosix(d, f))
  const one = await resolveOutputs({ projectDir: d, outputs: ['dist/**'], nestedProjectDirs: [] })
  const two = await resolveOutputs({
    projectDir: d,
    outputs: ['dist/**', '**/*.tsbuildinfo'],
    nestedProjectDirs: [],
  })
  expect(rel(one)).toEqual(['dist/a.js'])
  expect(rel(two)).toEqual(rel(one))
})

it('an escaped literal output directory is pruned like a plain one', async () => {
  // `out/\[x\]` names one path (a Next.js route dir), but the prune scope
  // read the `\` as a wildcard and left the emptied directory, which then
  // blocks a restore that holds a file there.
  const d = tmp()
  for (const n of ['x', '[x]']) {
    mkdirSync(path.join(d, 'out', n), { recursive: true })
    writeFileSync(path.join(d, 'out', n, 'f'), '1')
  }
  await cleanOutputs({
    projectDir: d,
    outputs: ['out/x', 'out/\\[x\\]'],
    nestedProjectDirs: [],
    committed: () => false,
  })
  expect(existsSync(path.join(d, 'out/x'))).toBe(false)
  expect(existsSync(path.join(d, 'out/[x]'))).toBe(false)
})

it.each([
  ['dist', 'dist', 'dist'],
  // The link's target names itself in the glob it is compared as.
  ['o[1]', String.raw`o\\[1\\]`, String.raw`o\[1\]`],
])(
  "an output reached through a link into %s, another task's outputs, is refused",
  async (dir, declared, shown) => {
    // `www -> dist`, `www/b` site's and `dist` gen's: the lock compared the
    // declared paths, and each clean or restore of dist deleted www/b under a
    // green run, every other run.
    const root = await makeWorkspace({ prefix: 'vx-linked-output-' })
    made.push(root)
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
    const app = await addProject(root, 'a', {
      config: `export default { tasks: {
      gen: { exec: { command: 'echo a' }, inputs: { files: ['src'] }, outputs: { files: ['${declared}'] }, cache: true },
      site: { exec: { command: 'echo b > www/b' }, inputs: { files: ['src'] }, outputs: { files: ['www/b'] }, cache: true },
    } }`,
      files: { src: 'x\n' },
    })
    mkdirSync(path.join(app, dir))
    symlinkSync(dir, path.join(app, 'www'))
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'fixture')
    const said: string[] = []
    const r = await run({
      cwd: root,
      // gen is not in the run: site's clean still deletes its outputs.
      tasks: ['site'],
      log: {
        status: (line) => said.push(line),
        taskStdout: () => {},
        taskStderr: (_node, chunk) => said.push(String(chunk)),
        taskComplete: () => {},
      },
    })
    const site = r.outcomes.find((o) => o.node.id === 'a#site')
    expect(site?.status, said.join('')).toBe('failed')
    expect(said.join('')).toContain(
      `so the output "www/b" lands at "${shown}/b", inside a#gen's ${JSON.stringify(shown)}`,
    )
  },
  30_000,
)

it("a workspaceFiles output reached through a root link into another project's outputs is refused", async () => {
  // `qlink -> packages/q/dist`, p's `qlink/x` and q's `dist`: the lock compared the
  // declared paths, and each clean of q/dist deleted x under a green run.
  const root = await makeWorkspace({ prefix: 'vx-linked-ws-output-' })
  made.push(root)
  await writeFile(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
  await addProject(root, 'p', {
    config: `export default { tasks: { b: { exec: { command: 'echo p > ../../qlink/x' }, inputs: { files: ['src'] }, outputs: { files: [], workspaceFiles: ['qlink/x'] }, cache: true } } }`,
    files: { src: 'x\n' },
  })
  const q = await addProject(root, 'q', {
    config: `export default { tasks: { b: { exec: { command: 'echo q > dist/y' }, inputs: { files: ['src'] }, outputs: { files: ['dist'] }, cache: true } } }`,
    files: { src: 'x\n' },
  })
  mkdirSync(path.join(q, 'dist'))
  symlinkSync('packages/q/dist', path.join(root, 'qlink'))
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
  const said: string[] = []
  const r = await run({
    cwd: root,
    tasks: ['p#b'],
    log: {
      status: (line) => said.push(line),
      taskStdout: () => {},
      taskStderr: (_node, chunk) => said.push(String(chunk)),
      taskComplete: () => {},
    },
  })
  expect(r.outcomes.find((o) => o.node.id === 'p#b')?.status, said.join('')).toBe('failed')
  expect(said.join('')).toContain(
    `so the output "qlink/x" lands at "packages/q/dist/x", inside q#b's "packages/q/dist"`,
  )
}, 30_000)
