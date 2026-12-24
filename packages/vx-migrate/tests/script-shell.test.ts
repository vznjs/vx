// `script-shell=bash`: the manager runs each script by bash. Inlined, sh ran it,
// and `src/{a,b}.ts` named one file where sh is dash, green.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'bun:test'
import type { MigrationPlan } from '@vzn/vx'
import { migrateScripts } from '../src/migrate-scripts.js'
import { mapNxWorkspace, type NxGraph } from '../src/nx/nx-map.js'
import type { PackageMeta } from '../src/packages.js'
import { mapTurboWorkspace } from '../src/turbo/turbo-map.js'
import { ownSplice } from './helpers/turbo-own.js'

const LIST = `printf '%s ' {a,b}.ts`

type Exec = { command: string; env?: object }

async function execs(
  files: Record<string, string>,
  scripts: Record<string, string> = { build: LIST },
): Promise<Record<string, Exec | undefined>> {
  const root = await mkdtemp(path.join(tmpdir(), 'vx-script-shell-'))
  try {
    const dir = path.join(root, 'packages', 'lib')
    await mkdir(dir, { recursive: true })
    const packageJson = { name: 'lib', scripts }
    await writeFile(path.join(root, 'package.json'), '{"name":"root"}')
    await writeFile(path.join(dir, 'package.json'), JSON.stringify(packageJson))
    for (const [name, text] of Object.entries(files)) await writeFile(path.join(root, name), text)
    await writeFile(path.join(root, 'turbo.json'), '{"tasks":{"build":{}}}')
    const metas: PackageMeta[] = [
      { name: 'lib', dir, packageJson: packageJson as never, configPath: null },
    ]
    const targets = { build: { executor: 'nx:run-script', options: { script: 'build' } } }
    const graph = {
      nodes: { lib: { data: { root: 'packages/lib', targets } } },
      dependencies: {},
    } as unknown as NxGraph
    const plans = {
      scripts: migrateScripts(metas),
      turbo: await mapTurboWorkspace(root, metas, { splice: ownSplice, persistentTodo: 'P' }),
      nx: await mapNxWorkspace(root, metas, graph, { cacheable: new Set() }),
    } as unknown as Record<string, MigrationPlan>
    return Object.fromEntries(
      Object.entries(plans).map(([from, plan]) => {
        const task = plan.projects[0]!.tasks.find((t) => t.name === 'build')!.task
        return [from, (task as { exec?: Exec }).exec]
      }),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const commands = async (
  ...args: Parameters<typeof execs>
): Promise<Record<string, string | undefined>> =>
  Object.fromEntries(Object.entries(await execs(...args)).map(([from, e]) => [from, e?.command]))

/** What sh prints of each, the forwarded arguments after it as vx puts them. */
const printed = (all: Record<string, string | undefined>, args = ''): Set<string> =>
  new Set(
    Object.values(all).map((c) => Bun.spawnSync(['sh', '-c', `${c}${args}`]).stdout.toString()),
  )

it('runs a script by the shell its repo sets, with the arguments after it', async () => {
  const pnpm = { 'pnpm-lock.yaml': '' }
  const npm = { 'package-lock.json': '{}' }
  for (const files of [
    { ...npm, '.npmrc': 'script-shell=bash\n' },
    { ...npm, '.npmrc': 'a=b\nscript-shell = "/bin/bash"\n' },
    { ...npm, '.npmrc': 'script-shell=sh\nscript-shell=bash # for {a,b}\n' },
    { 'yarn.lock': '# yarn lockfile v1\n', '.npmrc': 'script-shell=bash' },
    { ...pnpm, '.npmrc': 'script-shell=bash' },
    { ...pnpm, 'pnpm-workspace.yaml': 'packages: [packages/*]\nscriptShell: bash\n' },
    {
      ...pnpm,
      'pnpm-workspace.yaml': "packages: [packages/*]\ninclude: { ./more.yaml: '*' }\n",
      'more.yaml': 'scriptShell: bash\n',
    },
    { 'yarn.lock': '# yarn lockfile v1\n', '.yarnrc': 'script-shell "/bin/bash"\n' },
    // No lockfile: up to the repository's root, never the home folder's.
    { '.npmrc': 'script-shell=bash\npackage-lock=false\n' },
    { '.npmrc': 'script-shell=bash\n', 'packages/lib/.npmrc': 'registry=http://r.test\n' },
  ]) {
    const all = await commands(files)
    expect(Object.values(all).every((c) => /bash -c /.test(c!))).toBe(true)
    expect(printed(all)).toEqual(new Set(['a.ts b.ts ']))
    expect(printed(all, ` 'c d' '$x'`)).toEqual(new Set(['a.ts b.ts c d $x ']))
  }
})

it('keeps the hooks around it, and one that no argument can follow', async () => {
  const bash = { 'package-lock.json': '{}', '.npmrc': 'script-shell=bash' }
  const hooked = await commands(bash, { prebuild: 'echo {p,q}', build: LIST, postbuild: 'echo z' })
  expect(printed(hooked, ' c')).toEqual(new Set(['p q\na.ts b.ts c z\n']))
  const closed = await commands(bash, { build: 'if [[ a == a* ]]; then echo yes; fi' })
  expect(printed(closed)).toEqual(new Set(['yes\n']))
})

it('appends the arguments as text, as the manager does', async () => {
  const bash = { 'package-lock.json': '{}', '.npmrc': 'script-shell=bash' }
  for (const [build, args, says] of [
    ['echo src/{a,b}', ' --fix', 'src/a src/b --fix\n'],
    ['set -- q; echo "$@"', ` 'a  b' ''`, 'q a  b \n'],
    ['echo "[$1]"', ' x', '[] x\n'],
    ['echo a # why', ' x', 'a\n'],
    // The wrapper's own variables are none of the script's.
    ['echo "${a:-none} ${x:-none}" # why', ' foo', 'none none\n'],
    ['echo "${HOME:+h}"', ` "it's"`, "h it's\n"],
  ] as const)
    expect([build, printed(await commands(bash, { build }), args)]).toEqual([
      build,
      new Set([says]),
    ])
})

it("keeps the variable a script's own words ask for", async () => {
  const files = { 'package-lock.json': '{}', '.npmrc': 'script-shell=bash' }
  const all = await execs(files, { build: 'wireit' })
  expect(Object.values(all)).toMatchObject(
    ['scripts', 'turbo', 'nx'].map(() => ({
      command: `bash -c 'wireit "$@"' bash`,
      env: { define: { npm_lifecycle_event: 'build' } },
    })),
  )
})

it('leaves the command as it is under sh, a shell with no "$@", and Bun', async () => {
  const same = { scripts: LIST, turbo: LIST, nx: LIST }
  for (const files of [
    {},
    { 'package-lock.json': '{}', '.npmrc': 'script-shell=/bin/sh' },
    { 'package-lock.json': '{}', '.npmrc': '# script-shell=bash\n' },
    { 'package-lock.json': '{}', '.npmrc': 'script-shell=pwsh' },
    { 'bun.lock': '', '.npmrc': 'script-shell=bash' },
  ])
    expect(await commands(files)).toEqual(same)
})
