// The global install vx init runs uses the manager that started it, else the
// workspace's own, else one the machine has. Yarn 2+ removed `yarn global`,
// so `yarn dlx @vzn/vx init` failed at its first step; and with no runner
// named, an npm workspace got `bun add -g` on a machine with no Bun. npm's
// global went in with `--prefix .`: into the cwd's lib/ and bin/, off PATH.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { initInstalls } from '../src/cli/init.js'
import { migrateHint } from '../src/cli/select.js'
import { workspaceRunner } from '../src/cli/upgrade.js'

let root: string
const ws: Record<string, string> = {}
beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vx-init-global-'))
  for (const [name, files] of Object.entries({
    npm: ['package-lock.json'],
    pnpm: ['pnpm-lock.yaml'],
    bun: ['bun.lock'],
    yarn1: ['yarn.lock'],
    berry: ['yarn.lock', '.yarnrc.yml'],
  })) {
    const dir = await mkdtemp(path.join(root, `${name}-`))
    for (const f of ['package.json', ...files]) await writeFile(path.join(dir, f), '{}')
    ws[name] = dir
  }
  // Yarn 4 with no .yarnrc.yml: pinned through Corepack, or known by its lockfile.
  ws['corepack'] = await mkdtemp(path.join(root, 'corepack-'))
  await writeFile(path.join(ws['corepack'], 'package.json'), '{"packageManager":"yarn@4.5.0"}')
  await writeFile(path.join(ws['corepack'], 'yarn.lock'), '')
  ws['berrylock'] = await mkdtemp(path.join(root, 'berrylock-'))
  await writeFile(path.join(ws['berrylock'], 'package.json'), '{}')
  await writeFile(
    path.join(ws['berrylock'], 'yarn.lock'),
    '# yarn lockfile\n\n__metadata:\n  version: 8\n',
  )
})
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

const has =
  (...bins: string[]) =>
  (bin: string): boolean =>
    bins.includes(bin)
const fresh = (ua: string | undefined, dir: string, onPath: (bin: string) => boolean) =>
  initInstalls('1.2.3', ua, dir, undefined, '/bin/vx', [], onPath)[0]?.argv

describe('the global install vx init runs', () => {
  it('is skipped at the version already on PATH', () => {
    const steps = initInstalls(
      '1.2.3',
      'npm/10.9.0 node/v22',
      ws['npm']!,
      '1.2.3',
      '/bin/vx',
      [],
      has('npm'),
    )
    expect(steps.map((s) => s.argv.join(' '))).toEqual(['npm install @vzn/vx@1.2.3 --save-dev'])
  })

  it("is the starting manager's, npm going to its own prefix", () => {
    expect(fresh('npm/10.9.0 node/v22', ws['npm']!, has('npm', 'bun'))).toEqual([
      'npm',
      'install',
      '-g',
      '@vzn/vx@1.2.3',
    ])
    expect(fresh('pnpm/10.0.0 node/v22', ws['npm']!, has('npm', 'pnpm'))).toEqual([
      'pnpm',
      'add',
      '-g',
      '@vzn/vx@1.2.3',
    ])
    expect(fresh('yarn/1.22.22 npm/? node/v22', ws['yarn1']!, has('yarn', 'npm'))).toEqual([
      'yarn',
      'global',
      'add',
      '@vzn/vx@1.2.3',
    ])
  })

  it("is the workspace's own with no runner named, never one the machine lacks", () => {
    expect(fresh(undefined, ws['npm']!, has('npm'))).toEqual([
      'npm',
      'install',
      '-g',
      '@vzn/vx@1.2.3',
    ])
    expect(fresh(undefined, ws['pnpm']!, has('npm', 'pnpm'))).toEqual([
      'pnpm',
      'add',
      '-g',
      '@vzn/vx@1.2.3',
    ])
    expect(fresh(undefined, ws['pnpm']!, has('npm'))).toEqual([
      'npm',
      'install',
      '-g',
      '@vzn/vx@1.2.3',
    ])
    expect(fresh(undefined, ws['bun']!, has('bun', 'npm'))).toEqual([
      'bun',
      'add',
      '-g',
      '@vzn/vx@1.2.3',
    ])
  })

  it('is never yarn global under Yarn 2+', () => {
    expect(
      fresh('yarn/4.5.0 npm/? node/v22.0.0 linux x64', ws['berry']!, has('yarn', 'npm')),
    ).toEqual(['npm', 'install', '-g', '@vzn/vx@1.2.3'])
    for (const w of ['corepack', 'berrylock'])
      expect(fresh(undefined, ws[w]!, has('yarn', 'npm'))).toEqual([
        'npm',
        'install',
        '-g',
        '@vzn/vx@1.2.3',
      ])
    expect(fresh(undefined, ws['berry']!, has('yarn', 'pnpm'))).toEqual([
      'pnpm',
      'add',
      '-g',
      '@vzn/vx@1.2.3',
    ])
  })
})

describe('the vx-migrate line', () => {
  it("names the workspace's own runner", () => {
    expect(Object.fromEntries(Object.entries(ws).map(([k, d]) => [k, workspaceRunner(d)]))).toEqual(
      {
        npm: 'npx',
        pnpm: 'pnpm dlx',
        bun: 'bunx',
        yarn1: 'npx',
        berry: 'yarn dlx',
        corepack: 'yarn dlx',
        berrylock: 'yarn dlx',
      },
    )
  })

  // A bare name may be a day-old cached release, or newer than the vx this workspace installed.
  it('pins the running version', () => {
    expect([
      migrateHint(false, ws['pnpm']!, '0.0.656'),
      migrateHint(true, ws['npm']!, '0.0.656'),
      migrateHint(false, ws['npm']!, '0.0.0'),
    ]).toEqual([
      'pnpm dlx @vzn/vx-migrate@0.0.656',
      'npx @vzn/vx-migrate@0.0.656 --mjs',
      'npx @vzn/vx-migrate',
    ])
  })
})
