// nx() maps `@nx/enforce-module-boundaries` `depConstraints` into core's
// lock-time `run.rules.dependencies`, reading the ESLint config, never
// running it.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { WorkspaceConfig } from '@vzn/vx'
import { nx } from '../src/nx/index.js'
import { nxDependencyRules, ruledProjects, spareOrderOnly } from '../src/nx/nx-boundaries.js'

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'vx-nx-boundaries-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

// What `create-nx-workspace` writes (Nx 20+), with the scope and type
// constraints nx-examples declares in place of its `*` default.
const FLAT = `import nx from '@nx/eslint-plugin';

export default [
  ...nx.configs['flat/base'],
  { ignores: ['**/dist'] },
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'],
    rules: {
      '@nx/enforce-module-boundaries': [
        'error',
        {
          enforceBuildableLibDependency: true,
          allow: ['^.*/eslint(\\\\.base)?\\\\.config\\\\.[cm]?js$'],
          depConstraints: [
            // apps sit on top
            { sourceTag: 'type:app', onlyDependOnLibsWithTags: ['type:feature', 'type:ui', 'type:util'] },
            { sourceTag: 'scope:shared', onlyDependOnLibsWithTags: ["scope:shared"], },
            { sourceTag: 'scope:cart', notDependOnLibsWithTags: ['scope:products'] },
            { sourceTag: '*', onlyDependOnLibsWithTags: ['*'] },
            { allSourceTags: ['a', 'b'], onlyDependOnLibsWithTags: ['c'] },
            { sourceTag: '/^x/', onlyDependOnLibsWithTags: ['c'] },
            { sourceTag: 'type:ui', bannedExternalImports: ['lodash'] },
            // An empty deny alone checks nothing, and vx lock refuses such a rule.
            { sourceTag: 'type:util', notDependOnLibsWithTags: [] },
          ],
        },
      ],
    },
  },
];
`

const MAPPED = [
  { from: 'tag:type:app', allow: ['tag:type:feature', 'tag:type:ui', 'tag:type:util'] },
  { from: 'tag:scope:shared', allow: ['tag:scope:shared'] },
  { from: 'tag:scope:cart', deny: ['tag:scope:products'] },
  { from: '*', allow: ['*'] },
]

describe('nxDependencyRules', () => {
  it('reads a flat config’s literal constraints, leaving out what vx cannot say', async () => {
    await writeFile(path.join(root, 'eslint.config.mjs'), FLAT)
    expect(await nxDependencyRules(root)).toEqual(MAPPED)
  })

  it('reads a legacy .eslintrc.json, its overrides included', async () => {
    await writeFile(
      path.join(root, '.eslintrc.json'),
      `{
        // comments are allowed
        "overrides": [{
          "files": ["*.ts"],
          "rules": { "@nrwl/nx/enforce-module-boundaries": ["error", {
            "depConstraints": [{ "sourceTag": "type:app", "notDependOnLibsWithTags": ["type:app"] }]
          }] }
        }]
      }`,
    )
    expect(await nxDependencyRules(root)).toEqual([
      { from: 'tag:type:app', deny: ['tag:type:app'] },
    ])
  })

  it('maps nothing from constraints that are not a literal, or with no rule', async () => {
    await writeFile(
      path.join(root, 'eslint.config.mjs'),
      `const c = []; export default [{ rules: { '@nx/enforce-module-boundaries': ['error', { depConstraints: [...c] }] } }]`,
    )
    expect(await nxDependencyRules(root)).toBeUndefined()
    await writeFile(path.join(root, 'eslint.config.mjs'), `export default []`)
    expect(await nxDependencyRules(root)).toBeUndefined()
  })
})

// `vx lock` can only refuse, and Nx's lint passes with these.
describe('a rule that fails nobody', () => {
  const constraint =
    '{ "depConstraints": [{ "sourceTag": "a", "notDependOnLibsWithTags": ["b"] }] }'
  const RULE = '@nx/enforce-module-boundaries'
  const DENY = [{ from: 'tag:a', deny: ['tag:b'] }]
  it.each([
    ['"off"', undefined],
    ['0', undefined],
    ['"warn"', undefined],
    ['1', undefined],
    ['"error"', DENY],
    ['2', DENY],
  ])('severity %s', async (severity, rules) => {
    const entry = `"rules": { "${RULE}": [${severity}, ${constraint}] }`
    await writeFile(path.join(root, 'eslint.config.mjs'), `export default [{ ${entry} }]`)
    expect(await nxDependencyRules(root)).toEqual(rules)
    await rm(path.join(root, 'eslint.config.mjs'))
    await writeFile(path.join(root, '.eslintrc.json'), `{ ${entry} }`)
    expect(await nxDependencyRules(root)).toEqual(rules)
  })
})

it('a rule off in one block and an error in a later one is an error', async () => {
  const off = { rules: { '@nx/enforce-module-boundaries': 'off' } }
  const depConstraints = [{ sourceTag: 'a', notDependOnLibsWithTags: ['b'] }]
  const on = { rules: { '@nx/enforce-module-boundaries': ['error', { depConstraints }] } }
  const rules = [{ from: 'tag:a', deny: ['tag:b'] }]
  await writeFile(
    path.join(root, 'eslint.config.mjs'),
    `export default ${JSON.stringify([off, on])}`,
  )
  expect(await nxDependencyRules(root)).toEqual(rules)
  await rm(path.join(root, 'eslint.config.mjs'))
  await writeFile(
    path.join(root, '.eslintrc.json'),
    JSON.stringify({ ...off, overrides: [{ files: ['*.ts'], ...on }] }),
  )
  expect(await nxDependencyRules(root)).toEqual(rules)
})

// Nx's lint reads imports; `vx lock` checks every edge.
describe('spareOrderOnly', () => {
  const node = (name: string, tags: string[], dependsOn: unknown[] = []) => ({
    name,
    data: { root: name, tags, targets: { build: { dependsOn } } },
  })
  const projects = ruledProjects(
    {
      nodes: {
        web: node(
          'web',
          ['app'],
          ['^build', 'gen:build:types', { projects: ['tool'], target: 'build' }],
        ),
        server: node('server', ['app']),
        gen: node('gen', ['app']),
        tool: node('tool', ['app']),
        other: node('other', ['app']),
      },
      dependencies: {
        web: [
          { source: 'web', target: 'server', type: 'implicit' },
          { source: 'web', target: 'other', type: 'static' },
          { source: 'web', target: 'other', type: 'implicit' },
        ],
      },
    } as never,
    (dir) => `@x/${dir}`,
  )

  it('names what a project waits for and never imports', () => {
    expect(projects.find((p) => p.name === '@x/web')).toEqual({
      name: '@x/web',
      tags: ['app'],
      orderOnly: ['@x/server', '@x/gen', '@x/tool'],
    })
  })

  it('lets those through and keeps the imported one refused', () => {
    expect(
      spareOrderOnly(
        [
          { from: 'tag:app', allow: ['tag:lib'] },
          { from: 'tag:app', deny: ['tag:app'] },
        ],
        projects,
      ),
    ).toEqual([
      { from: 'tag:app', allow: ['tag:lib', '@x/server', '@x/gen', '@x/tool'] },
      { from: 'tag:app', deny: ['@x/web', '@x/other'] },
    ])
  })

  it('CONTROL: a rule for projects that wait for nobody is left as written', () => {
    const rules = [{ from: '@x/server', deny: ['tag:app'] }]
    expect(spareOrderOnly(rules, projects)).toEqual(rules)
  })
})

describe('nx() config stage, under vx lock', () => {
  const stage = async (workspace: WorkspaceConfig, lock = true) => {
    const plugin = nx() as unknown as {
      config(w: WorkspaceConfig, ctx: { workspaceRoot: string; lock: boolean }): Promise<void>
    }
    await plugin.config(workspace, { workspaceRoot: root, lock })
    return workspace.run?.rules
  }

  it('fills run.rules.dependencies when the workspace sets none, and keeps its own', async () => {
    await writeFile(path.join(root, 'eslint.config.mjs'), FLAT)
    // A run reads no lint config: only `vx lock` checks the rules.
    expect(await stage({}, false)).toBeUndefined()
    expect(await stage({ run: { rules: { exclusiveOutputs: false } } })).toEqual({
      exclusiveOutputs: false,
      dependencies: MAPPED,
    })
    const own = [{ from: 'a', deny: ['b'] }]
    expect(await stage({ run: { rules: { dependencies: own } } })).toEqual({ dependencies: own })
  })
})

describe('vx lock on a repo whose own lint is green', () => {
  const lock = async (type: string) => {
    const nodes: Record<string, object> = {}
    for (const name of ['web', 'server']) {
      await mkdir(path.join(root, name), { recursive: true })
      nodes[name] = { name, data: { root: name, tags: ['app'], targets: {} } }
    }
    const dependencies = { web: [{ source: 'web', target: 'server', type }], server: [] }
    await Bun.write(
      path.join(root, 'graph.json'),
      JSON.stringify({ graph: { nodes, dependencies } }),
    )
    await Bun.write(path.join(root, 'package.json'), '{ "name": "r", "private": true }')
    await Bun.write(
      path.join(root, '.eslintrc.json'),
      `{ "rules": { "@nx/enforce-module-boundaries": ["error", { "depConstraints": [
        { "sourceTag": "app", "notDependOnLibsWithTags": ["app"] }] }] } }`,
    )
    const index = path.resolve(import.meta.dir, '..', 'src', 'index.ts')
    await Bun.write(
      path.join(root, '.vx', 'workspace.mjs'),
      `import { nx } from ${JSON.stringify(index)}\nexport default { plugins: [nx({ graph: 'graph.json' })] }\n`,
    )
    Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root })
    const vx = path.resolve(import.meta.dir, '../node_modules/@vzn/vx/src/bin.ts')
    const r = Bun.spawnSync({ cmd: [process.execPath, vx, 'lock'], cwd: root })
    return [r.exitCode, r.stderr.toString().includes('web')]
  }

  it('takes an app that waits for another, and refuses one that imports it', async () => {
    expect(await lock('implicit')).toEqual([0, false])
    expect(await lock('static')).toEqual([1, true])
  }, 30_000)
})
