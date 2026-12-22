// A table that says it lists every field, setting, variable or flag does:
// five of them missed `allowFailures` or `inputs.external` (2026-12-22).
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { SETTINGS } from '../node_modules/@vzn/vx/src/settings.ts'

const CORE = path.resolve(import.meta.dir, '../node_modules/@vzn/vx')
const page = (name: string): string =>
  readFileSync(path.resolve(import.meta.dir, `../src/content/docs/docs/${name}.mdx`), 'utf8')
const schema = readFileSync(path.join(CORE, 'src/workspace/config-schema.ts'), 'utf8')

/** The fields `vx lock` accepts at one level of a task, from the schema's own set. */
function fields(set: string, at: string): string[] {
  const body = new RegExp(`^const ${set} = new Set\\(\\[([^\\]]*)`, 'm').exec(schema)
  if (!body) throw new Error(`config-schema.ts has no ${set}`)
  return [...body[1]!.matchAll(/'(\w+)'/g)].map((m) => `${at}${m[1]}`)
}

const INPUTS = [
  ...fields('INPUT_FIELDS', 'inputs.').filter((f) => f !== 'inputs.stability'),
  ...fields('INPUT_STABILITY_FIELDS', 'inputs.stability.'),
]
const OUTPUTS = fields('OUTPUT_FIELDS', 'outputs.')
const missing = (text: string, names: readonly string[]): string[] =>
  names.filter((n) => !text.includes(`\`${n}\``))

it('Tasks: every task field', () => {
  const table = page('tasks').split('title="Every task field"')[1]!.split('</Deeper>')[0]!
  const names = [
    ...fields('TASK_FIELDS', '').filter((f) => f !== 'inputs' && f !== 'outputs'),
    ...fields('EXEC_FIELDS', 'exec.'),
    ...fields('ENV_FIELDS', 'exec.env.'),
    ...INPUTS,
    ...OUTPUTS,
  ]
  expect(names.length).toBeGreaterThan(20)
  expect(missing(table, names)).toEqual([])
})

it('Caching: every caching field', () => {
  const list = page('caching').split('title="Every caching field"')[1]!.split('</Deeper>')[0]!
  expect(missing(list, [...INPUTS, ...OUTPUTS])).toEqual([])
})

it('Workspace: every setting of .vx/workspace.ts', () => {
  const settings = SETTINGS.filter((s) => s.config !== false).map((s) => s.path)
  expect(missing(page('workspace'), settings)).toEqual([])
})

it('Environment variables: every VX_* setting', () => {
  const vars = SETTINGS.filter((s) => s.env !== false).map(
    (s) =>
      `VX_${s.path
        .replaceAll('.', '_')
        .replace(/([a-z])([A-Z])/g, '$1_$2')
        .toUpperCase()}`,
  )
  expect(missing(page('environment-variables'), vars)).toEqual([])
})

it('Running tasks: every vx run flag', () => {
  const surface = JSON.parse(
    readFileSync(path.join(CORE, 'tests/contract/cli-surface.json'), 'utf8'),
  ) as { verbs: { run: string[] } }
  const list = page('running-tasks').split('title="Every vx run flag"')[1]!
  const said = new Set([...list.matchAll(/`(--[\w-]+)/g)].map((m) => m[1]))
  expect(surface.verbs.run.filter((f) => f !== '--help' && !said.has(f))).toEqual([])
})
