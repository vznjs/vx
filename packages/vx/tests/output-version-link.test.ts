// A build that writes one folder per version and points a link at the newest,
// both declared: a hit leaves what that build left, whichever version stood.
import { rm, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync, readlinkSync } from 'node:fs'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { vx } from './helpers/vx.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

let root = ''
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const link = 'V=$(cat v); mkdir -p rel/$V; echo $V > rel/$V/f; ln -sfn rel/$V current'
const flip =
  'V=$(cat v); mkdir -p rel/$V; echo $V > rel/$V/f; rm -rf current; if [ $V = 1 ]; then ln -s rel/1 current; else mkdir current; echo $V > current/f; fi'

for (const [what, command, globs] of [
  ['a link', link, ['rel/**', 'current/**']],
  ['a link, in braces', link, ['{rel,current}/**']],
  ['an absolute link', link.replace('-sfn ', '-sfn $PWD/'), ['rel/**', 'current/**']],
  ['a link or a folder', flip, ['rel/**', 'current/**']],
  ['a link or a folder, in braces', flip, ['{rel,current}/**']],
] as const)
  it(`${what} declared as a folder comes back as its build left it`, async () => {
    const { dir, run } = await workspace(command, globs)
    const right = async (v: string): Promise<void> => {
      expect(await run(v)).toMatch(/local 1[✓↓]/)
      expect(readFileSync(path.join(dir, 'current/f'), 'utf8')).toBe(`${v}\n`)
      if (command !== flip || v === '1')
        expect(readlinkSync(path.join(dir, 'current'))).toBe(`rel/${v}`)
      expect(existsSync(path.join(dir, 'rel', v === '1' ? '2' : '1'))).toBe(false)
    }
    await run('1')
    await run('2')
    for (const v of ['1', '1', '2', '1']) await right(v)
    await rm(path.join(dir, 'current'), { recursive: true })
    await rm(path.join(dir, 'rel'), { recursive: true })
    await right('1')
  }, 60_000)

it('a link into outputs named in part is no place to write another version', async () => {
  const { dir, run } = await workspace(link.replace('; ln', '; echo $V > rel/$V/g; ln'), [
    'rel/*/f',
    'current',
  ])
  await run('1')
  await run('2')
  for (const v of ['1', '1', '2']) {
    expect(await run(v)).toMatch(/local 1[✓↓]/)
    for (const f of ['f', 'g'])
      expect(readFileSync(path.join(dir, 'current', f), 'utf8')).toBe(`${v}\n`)
  }
  expect(readFileSync(path.join(dir, 'rel/2/g'), 'utf8')).toBe('2\n')
}, 60_000)

async function workspace(command: string, globs: readonly string[]) {
  root = await makeWorkspace({ prefix: 'vx-version-link-' })
  await writeFile(path.join(root, '.gitignore'), 'rel\ncurrent\n.vx/cache/\n.vx/tmp/\n')
  const dir = await addProject(root, 'app', {
    config: `export default { tasks: { build: { exec: { command: ${JSON.stringify(command)} },
      inputs: { files: ['v'] }, outputs: { files: ${JSON.stringify(globs)} }, cache: true } } }`,
    files: { v: '0\n' },
  })
  gitIn(root)('add', '-A')
  gitIn(root)('commit', '-q', '-m', 'fixture')
  const run = async (v: string): Promise<string> => {
    await writeFile(path.join(dir, 'v'), `${v}\n`)
    const r = await vx(root, ['run', 'app#build'])
    expect(r.code, r.text).toBe(0)
    return r.text
  }
  return { dir, run }
}
