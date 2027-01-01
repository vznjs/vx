// `npx @vzn/vx-migrate` on a machine with Node and no Bun ended at "env:
// 'bun': No such file": the bin is a Node file that starts the Bun inside
// the released vx npm installs beside it, else the `bun` on PATH.
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'bun:test'

const NODE = Bun.which('node')
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vx-migrate-node-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function exe(file: string, says: string): void {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `#!/bin/sh\necho "${says}"\nexit 3\n`)
  chmodSync(file, 0o755)
}

const glibc =
  process.platform !== 'linux' ||
  existsSync(process.arch === 'x64' ? '/lib64/ld-linux-x86-64.so.2' : '/lib/ld-linux-aarch64.so.1')

describe.skipIf(NODE === null)('the vx-migrate bin under Node', () => {
  const nm = path.join(root, 'node_modules')
  const src = path.join(nm, '@vzn', 'vx-migrate', 'src')
  mkdirSync(src, { recursive: true })
  cpSync(path.resolve(import.meta.dir, '..', 'src', 'bin.cjs'), path.join(src, 'bin.cjs'))
  mkdirSync(path.join(nm, '.bin'))
  const bin = path.join(nm, '.bin', 'vx-migrate')
  symlinkSync('../@vzn/vx-migrate/src/bin.cjs', bin)
  const run = (tools: string): [number | null, string, string] => {
    const p = Bun.spawnSync({
      cmd: [NODE!, bin, '--dry', 'a b'],
      cwd: root,
      env: { PATH: tools },
    })
    return [p.exitCode, p.stdout.toString(), p.stderr.toString()]
  }
  const args = `${src}/bin.ts --dry a b\n`

  it('names what is missing with no released vx and no bun', () => {
    const [code, , err] = run('/nonexistent')
    expect([code, err.split(';')[0]]).toEqual([
      1,
      'vx-migrate: no released vx beside this package and no bun on PATH',
    ])
  })

  it('runs bin.ts with the bun on PATH', () => {
    exe(path.join(root, 'tools', 'bun'), 'bun $*')
    expect(run(path.join(root, 'tools')).slice(0, 2)).toEqual([
      3,
      `bun --no-env-file --no-install --config=/dev/null ${args}`,
    ])
  })

  it.skipIf(!glibc)(
    'prefers the released vx beside it, given the script alone: it has no Bun flags',
    () => {
      mkdirSync(path.join(nm, '@vzn', 'vx'))
      exe(path.join(nm, '@vzn', `vx-${process.platform}-${process.arch}`, 'vx'), 'vx $*')
      expect(run(path.join(root, 'tools')).slice(0, 2)).toEqual([3, `vx ${args}`])
    },
  )
})
