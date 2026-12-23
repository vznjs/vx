// What the sandbox makes on the host so a write grant has something to bind
// is never the task's output, nor another task's input, and the command finds
// its named outputs gone, as it does outside the sandbox.

import { existsSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { type Box, makeBox } from './helpers/box.js'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { pluginSource } from './helpers/plugin.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'

const available = await sandboxAvailable('sandbox made folders test')

let root: string | undefined
afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})
async function box(files: Record<string, string> = {}): Promise<Box> {
  const b = await makeBox(files)
  root = b.root
  return b
}
/** macOS 27's `cp` asks it. */
const more = (outputs: string[]) => ({
  task: { inputs: { files: ['public/**'] }, outputs: { files: outputs }, cache: true },
})
const allow = (write: string[]) => ({ read: ['.'], write, systemInfo: ['vfs.disk-space'] })

describe.skipIf(!available)('what vx makes for a write grant', () => {
  // A lint beside it read the empty `report.json`, and a build saved it.
  it('is never a file the task has yet to write', async () => {
    const b = await box({ 'public/a': 'a\n' })
    const run = b.task(
      'touch up/on; until [ -e up/go ]; do sleep 0.02; done; echo {} > gen/report.json; echo {} > r.json',
      allow(['gen/report.json', 'r.json', 'up/']),
    )
    for (let i = 0; i < 400 && !existsSync(path.join(b.dir, 'up/on')); i++) await Bun.sleep(20)
    const during = [existsSync(path.join(b.dir, 'r.json')), readdirSync(path.join(b.dir, 'gen'))]
    writeFileSync(path.join(b.dir, 'up/go'), '')
    const r = await run
    expect([during, r.status, r.lines]).toEqual([[false, []], 'success', []])
    expect([b.read('r.json'), b.read('gen/report.json')]).toEqual(['{}\n', '{}\n'])
  })

  // It landed in `dist/public`, and was saved there.
  it.each([
    ['cp -r public dist', ['dist'], ['dist/'], 'index.html'],
    ['cp -r public dist', ['dist/'], ['dist'], 'index.html'],
    ['cp -r public dist', ['dist'], ['@/dist/'], 'index.html'],
    ['cp -r public dist', ['dist'], ['@//dist/'], 'index.html'],
    ['cp -r public dist', ['dist'], ['@/dist/.'], 'index.html'],
    // A file granted beside it has the whole package bound.
    ['cp -r public dist; echo > log.txt', ['dist'], ['dist/', 'log.txt'], 'index.html'],
    ['mkdir dist && cp public/index.html dist/', ['dist'], ['dist/'], 'index.html'],
    ['mkdir t && cp public/index.html t/ && mv t dist', ['dist'], ['dist/', 't'], 'index.html'],
    // The outputs name what is in the folder: it stands, empty.
    ['cp public/index.html dist/', ['dist/**'], ['dist/'], 'index.html'],
  ])('is gone when `%s` starts, output %j, grant %j', async (command, outputs, write, file) => {
    const b = await box({ 'public/index.html': 'hi\n' })
    for (let i = 0; i < 2; i++) {
      writeFileSync(path.join(b.dir, 'public/index.html'), `hi ${i}\n`)
      const r = await b.task(command, allow(write.map((w) => w.replace('@', b.dir))), more(outputs))
      expect([r.status, r.said, r.lines]).toEqual(['success', r.said, []])
      expect(readdirSync(path.join(b.dir, 'dist'))).toEqual([file])
      expect(readFileSync(path.join(b.dir, 'dist', file), 'utf8')).toBe(`hi ${i}\n`)
    }
  })

  // Staged where each folder lies, beside the task's own too: `out/p/public`.
  it.each<[string, string[], object]>([
    ['out/p', ['../../out/p/'], { files: [], workspaceFiles: ['out/p'] }],
    ['out', ['../../out/'], { files: [], workspaceFiles: ['out'] }],
    ['packages/app/build/site', ['build/site/'], { files: ['build/site'] }],
    ['packages/app/es', ['{dist,es}/'], { files: ['{dist,es}'] }],
    [
      'out/p packages/app/dist packages/app/g/x',
      ['../../out/p/', 'dist/', 'g/x/'],
      { files: ['dist', 'g/x'], workspaceFiles: ['out/p'] },
    ],
  ])('is gone when the command starts: %s', async (dirs, write, outputs) => {
    const b = await box({ 'public/index.html': 'hi\n' })
    const all = dirs.split(' ').map((d) => path.join(b.root, d))
    const task = { inputs: { files: ['public/**'] }, outputs, cache: true }
    const copies = all.map((d) => `cp -r public ${path.relative(b.dir, d)}`).join(' && ')
    const r = await b.task(copies, allow(write), { task })
    expect([r.status, r.lines, all.map((d) => readdirSync(d))]).toEqual([
      'success',
      [],
      all.map(() => ['index.html']),
    ])
    for (const d of all) await rm(d, { recursive: true })
    const empty = await b.task('true', allow(write), { task })
    expect([empty.status, all.map((d) => existsSync(d))]).toEqual(['failed', all.map(() => false)])
  })

  // The stage takes any write there, and goes: refused before, it was lost.
  it.each([
    ['out/stray', 'out/p'],
    ['stray', 'out'],
  ])('a write of %s beside the output %s fails the task', async (stray, output) => {
    const b = await box({ 'public/a': 'a\n' })
    const r = await b.task(
      `cp -r public ../../${output}; mkdir -p ../../out; echo > ../../${stray}`,
      allow([`../../${output}/`]),
      { task: { outputs: { files: [], workspaceFiles: [output] } } },
    )
    expect([r.status, existsSync(path.join(b.root, stray)), r.lines[0]]).toEqual([
      'failed',
      false,
      // No stage on a Mac: its sandbox refuses the write itself.
      expect.stringContaining(
        process.platform === 'darwin'
          ? `refused writes outside the project, which are not reported as violations: ${path.join(b.root, stray)}. `
          : `= a write no grant covers  [${path.join(b.root, stray)}]`,
      ),
    ])
  })

  it('an open under a folder that is not there is no write', async () => {
    const b = await box({ 'public/a': 'a\n' })
    const r = await b.task(
      'cp -r public ../../out; echo > ../../none/x || true',
      allow(['../../out/']),
      {
        task: { outputs: { files: [], workspaceFiles: ['out'] } },
      },
    )
    expect([r.status, r.lines]).toEqual(['success', []])
  })

  it('is gone in a workspace reached through a link', async () => {
    const b = await box({ 'public/a': 'a\n' })
    const link = `${b.root}-link`
    symlinkSync(b.root, link)
    try {
      const task = { outputs: { files: [], workspaceFiles: ['out/p'] } }
      const r = await b.task('cp -r public ../../out/p', allow(['../../out/p/']), {
        task,
        cwd: link,
      })
      expect([r.status, readdirSync(path.join(b.root, 'out/p'))]).toEqual(['success', ['a']])
    } finally {
      await rm(link)
    }
  })

  // The empty folder passed as the output, and was saved.
  it.each([
    ['dist', 'dist/'],
    ['g/x', 'g/x/'],
  ])('is no output of a build that wrote nothing: %s, grant %s', async (output, write) => {
    const b = await box({ 'public/a': 'a\n' })
    const r = await b.task('true', allow([write]), more([output]))
    expect([r.status, r.said.includes('outputs matched no files')]).toEqual(['failed', true])
    expect(existsSync(path.join(b.dir, output))).toBe(false)
  })

  it('is an output once the task made it', async () => {
    const b = await box({ 'public/a': 'a\n' })
    const r = await b.task('mkdir dist', allow(['dist/']), more(['dist']))
    expect([r.status, readdirSync(path.join(b.dir, 'dist'))]).toEqual(['success', []])
  })
})

describe.skipIf(!available)('a task an executor runs elsewhere', () => {
  it.each([
    ['throws', "throw new Error('WIRE-DOWN')", 'failed', false],
    [
      'fails',
      'return { exitCode: 1, durationMs: 1, stdout: "", stderr: "", violations: [] }',
      'failed',
      false,
    ],
    // Its output is an empty folder, as it put it here.
    [
      'passes',
      'return { exitCode: 0, durationMs: 1, stdout: "", stderr: "", violations: [] }',
      'success',
      true,
    ],
  ])('that %s: its folder made here', async (_, does, status, there) => {
    const b = await box({ 'public/a': 'a\n' })
    await Bun.write(
      path.join(b.root, '.vx/workspace.mjs'),
      localWorkspaceSource([
        pluginSource(
          'org/elsewhere',
          `{ executor() { return {
             name: 'elsewhere',
             capabilities: { sandbox: true },
             async execute() { ${does} },
           } } }`,
        ),
      ]),
    )
    const r = await b.task('mkdir dist', allow(['dist/']), more(['dist']))
    expect([r.status, existsSync(path.join(b.dir, 'dist'))]).toEqual([status, there])
  })
})

describe.skipIf(!available)('a file granted by its whole path', () => {
  // It passed only where the folder was there already.
  it.each([
    ['in the project', (b: Box) => path.join(b.dir, 'gen/g.txt')],
    ['in the workspace', (b: Box) => path.join(b.root, 'shared/g.txt')],
    ['outside it', (b: Box) => path.join(`${b.root}-out`, 'tool/g.txt')],
  ])('%s is written in a folder not there yet', async (_, at) => {
    const b = await box()
    const file = at(b)
    try {
      const r = await b.task(`mkdir -p ${path.dirname(file)} && echo x > ${file}`, {
        read: ['.'],
        write: [file],
      })
      expect([r.status, r.lines, existsSync(file)]).toEqual(['success', [], true])
    } finally {
      await rm(`${b.root}-out`, { recursive: true, force: true })
    }
  })
})

describe.skipIf(!available || process.platform !== 'linux')('a link made at its grant', () => {
  it('is granted; a write through it is not', async () => {
    const b = await box({ 'public/a': 'a\n' })
    const linked = await b.task('ln -s public/a now', allow(['now']))
    expect([linked.status, linked.lines]).toEqual(['success', []])
    await rm(path.join(b.dir, 'now'))
    const through = await b.task('ln -s public/a now && echo x > now', allow(['now']))
    expect(through.status).toBe('failed')
  })

  // Its key names no `public/a`, and an edit there replayed the old copy.
  it('shows no input the key never saw', async () => {
    const b = await box({ 'public/a': 'a\n' })
    const r = await b.task(
      'ln -s public/a now && cat now > out.txt',
      { write: ['now', 'out.txt'] },
      { task: { inputs: { files: [] }, outputs: { files: ['out.txt'] }, cache: true } },
    )
    expect([r.status, r.lines.some((l) => l.includes('public/a'))]).toEqual(['failed', true])
  })
})

describe.skipIf(!available || process.platform !== 'linux')(
  'a file something else puts in the outputs of a sandboxed task',
  () => {
    const more = {
      task: { cache: true, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] } },
    }
    const meanwhile = async (dir: string) => {
      while (!existsSync(path.join(dir, 'up/1'))) await Bun.sleep(10)
      writeFileSync(path.join(dir, 'dist/note'), 'theirs')
      await Bun.write(path.join(dir, 'dist/theirs/x'), 'x')
      await Bun.write(path.join(dir, 'dist/bin/x'), 'x')
      writeFileSync(path.join(dir, 'up/2'), '')
    }
    const waits = 'echo > up/1; while [ ! -e up/2 ]; do sleep 0.02; done'

    it('stays there, and is not in its entry', async () => {
      const b = await box({ 'src/a': '1', 'up/x': '' })
      const command = `mkdir -p dist/own dist/bin; echo a > dist/own/a; ${waits}`
      const go = () => b.task(command, allow(['dist/', 'up/']), more)
      const [first] = await Promise.all([go(), meanwhile(b.dir)])
      expect(first.status).toBe('success')
      expect([b.read('dist/own/a'), b.read('dist/note'), b.read('dist/theirs/x')]).toEqual([
        'a\n',
        'theirs',
        'x',
      ])
      rmSync(path.join(b.dir, 'dist'), { recursive: true })
      expect((await go()).status).toBe('cache-hit')
      expect(readdirSync(path.join(b.dir, 'dist')).sort()).toEqual(['bin', 'own'])
      expect(readdirSync(path.join(b.dir, 'dist/bin'))).toEqual([])
    })

    it('is no output of a task that wrote none', async () => {
      const b = await box({ 'src/a': '1', 'up/x': '' })
      const go = () => b.task(waits, allow(['dist/', 'up/']), more)
      const [r] = await Promise.all([go(), meanwhile(b.dir)])
      expect([r.status, r.said]).toEqual([
        'failed',
        expect.stringContaining('matched no files (dist/**)'),
      ])
      expect(r.said).not.toContain('dist/note')
    })
  },
)
