// Nx runs `nx:run-script` as `<pm> run <name>`, which sets `$npm_*`; the
// inlined body ran without them, so `echo $npm_package_version` printed
// nothing under `nx()`. The ones the body reads are defined from the
// manifest, as core's `vx init` defines them (D-34).
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import type { PackageMeta } from '../src/packages.js'
import { mapNxWorkspace, type NxGraph } from '../src/nx/nx-map.js'

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'vx-nx-run-script-env-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function exec(
  scripts: Record<string, string>,
  script: string,
  manifestField?: (key: string, text?: boolean) => unknown,
  filesRead?: ReadonlySet<string>,
  manifest: object = { name: '@acme/a', version: '1.2.3' },
) {
  const dir = path.join(root, 'packages', 'a')
  await mkdir(dir, { recursive: true })
  const packageJson = { ...manifest, scripts }
  await writeFile(path.join(dir, 'package.json'), JSON.stringify(packageJson))
  const meta: PackageMeta = {
    name: '@acme/a',
    dir,
    packageJson: packageJson as never,
    configPath: null,
  }
  const nodes = {
    a: {
      data: {
        root: 'packages/a',
        targets: { [script]: { executor: 'nx:run-script', options: { script } } },
      },
    },
  }
  const m = await mapNxWorkspace(root, [meta], { nodes, dependencies: {} } as NxGraph, {
    cacheable: new Set(),
    ...(manifestField !== undefined ? { manifestField } : {}),
    ...(filesRead !== undefined ? { filesRead: () => filesRead } : {}),
  })
  const t = m.projects[0]!.tasks.find((x) => x.name === script)!
  const e = t.task!['exec'] as { env?: { define?: Record<string, unknown> } }
  const define = Object.fromEntries(
    Object.entries(e.env?.define ?? {}).filter(([k]) => k.startsWith('npm_')),
  )
  return { define, todos: t.todos }
}

it('defines the $npm_* a script reads from the manifest; any other is a todo', async () => {
  expect(
    await exec(
      { gen: 'echo $npm_package_name ${npm_package_version} $npm_lifecycle_event $npm_config_x' },
      'gen',
    ),
  ).toEqual({
    define: {
      npm_package_name: '@acme/a',
      npm_package_version: '1.2.3',
      npm_lifecycle_event: 'gen',
    },
    todos: [
      "nx:run-script: `$npm_config_x` is set by the package manager's `run`, not here — unset",
    ],
  })
})

// A folded `pre` hook runs as its own script under npm, with its own event:
// the folded command sets each part's, so no define and no todo.
it('a folded hook leaves npm_lifecycle_event to the command', async () => {
  expect(await exec({ pregen: 'echo pre', gen: 'echo $npm_lifecycle_event' }, 'gen')).toEqual({
    define: { npm_package_name: '@acme/a', npm_package_version: '1.2.3' },
    todos: [],
  })
})

// A file the script runs reads them too: a Vite config's
// `process.env.npm_package_version` built `undefined` under `nx()`. The live
// plugin gives every script the name and version; a written config, which
// would import the manifest for them, only a script that names one.
it('gives every script the name and version under the live plugin', async () => {
  expect(await exec({ build: 'vite build' }, 'build')).toEqual({
    define: {
      npm_package_name: '@acme/a',
      npm_package_version: '1.2.3',
      npm_lifecycle_event: 'build',
    },
    todos: [],
  })
  expect(await exec({ build: 'vite build' }, 'build', (key) => ({ raw: `pkg.${key}` }))).toEqual({
    define: {},
    todos: [],
  })
})

it('a script reading $npm_package_config_* gets the config field', async () => {
  const manifest = { name: '@acme/a', config: { port: 8080, host: 'h' } }
  const cmd = { dev: 'vite --port $npm_package_config_port' }
  // Written: read from the imported manifest, as text.
  expect(
    (
      await exec(
        cmd,
        'dev',
        (k, text) => ({ raw: text ? `String(pkg.${k})` : `pkg.${k}` }),
        undefined,
        manifest,
      )
    ).define,
  ).toEqual({ npm_package_config_port: { raw: 'String(pkg.config.port)' } })
  // Live: every config field, as `<pm> run` sets them.
  expect((await exec(cmd, 'dev', undefined, undefined, manifest)).define).toEqual({
    npm_package_name: '@acme/a',
    npm_lifecycle_event: 'dev',
    npm_package_config_port: '8080',
    npm_package_config_host: 'h',
  })
})

// A written config: a var only the package's files read is defined as if
// the command named it; one the manifest lacks stays unset with no to-do,
// as the command never named it.
it('a var the package files read is defined; a missing one is no todo', async () => {
  const field = (k: string) => ({ raw: `pkg.${k}` })
  const read = new Set(['npm_package_version', 'npm_package_name', 'npm_lifecycle_event'])
  expect(await exec({ b: 'vite build' }, 'b', field, read, { version: '1.2.3' })).toEqual({
    define: { npm_package_version: { raw: 'pkg.version' }, npm_lifecycle_event: 'b' },
    todos: [],
  })
  // CONTROL: the command naming it is still a to-do.
  expect(
    (await exec({ b: 'echo $npm_package_name' }, 'b', field, read, { version: '1.2.3' })).todos,
  ).toEqual([
    "nx:run-script: `$npm_package_name` is set by the package manager's `run`, not here — unset",
  ])
})
