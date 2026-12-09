// create-t3-turbo runs lint as `turbo run lint --continue -- --cache
// --cache-location .cache/.eslintcache`, and turbo.json declares that cache
// file as lint's output. The migration took each package's bare `eslint`
// script, so every migrated lint wrote no declared output and failed.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import type { PackageMeta } from '../src/packages.js'
import { migrateTurbo } from '../src/migrate-turbo.js'

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'vx-migrate-forwarded-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function tasks(
  rootScripts: Record<string, string>,
  scripts: Record<string, string> = { lint: 'eslint', build: 'tsc', test: 'vitest run' },
): Promise<Record<string, Record<string, unknown> | null>> {
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'root', scripts: rootScripts }),
  )
  await writeFile(
    path.join(root, 'turbo.json'),
    JSON.stringify({ tasks: { lint: { outputs: ['.cache/.eslintcache'] }, build: {}, test: {} } }),
  )
  const dir = path.join(root, 'packages', 'a')
  await mkdir(dir, { recursive: true })
  const metas: PackageMeta[] = [
    {
      name: 'a',
      dir,
      packageJson: {
        name: 'a',
        scripts,
      } as never,
      configPath: null,
    },
  ]
  const plan = await migrateTurbo(root, metas)
  const a = plan.projects.find((p) => p.name === 'a')!
  return Object.fromEntries(
    a.tasks.map((t) => [t.name, t.task?.['exec'] as Record<string, unknown> | null]),
  )
}

async function commands(
  rootScripts: Record<string, string>,
  scripts?: Record<string, string>,
): Promise<Record<string, unknown>> {
  const t = await tasks(rootScripts, scripts)
  return Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v?.['command']]))
}

it("carries the words a root script forwards to its own task's command", async () => {
  const c = await commands({
    lint: 'turbo run lint --continue -- --cache --cache-location .cache/.eslintcache',
    'lint:fix': 'turbo run lint --continue -- --fix',
    build: 'turbo run build',
    test: 'turbo run test --filter=a -- --coverage',
  })
  expect(c['lint']).toBe('eslint --cache --cache-location .cache/.eslintcache')
  expect(c['build']).toBe('tsc')
  // A filter means the words reach only some packages.
  expect(c['test']).toBe('vitest run')
})

it('leaves a command alone when the forwarded words hold a shell operator', async () => {
  const c = await commands({ lint: 'turbo run lint -- --cache && echo done' })
  expect(c['lint']).toBe('eslint')
})

it('reads a turbo flag whose value is the next word', async () => {
  const c = await commands({ lint: 'turbo run lint --concurrency 4 -- --cache' })
  expect(c['lint']).toBe('eslint --cache')
})

it('leaves a command alone when the flags hold an operator or pick packages', async () => {
  expect((await commands({ lint: 'turbo run lint --continue;echo -- --fix' }))['lint']).toBe(
    'eslint',
  )
  expect((await commands({ lint: 'turbo run lint --scope=a -- --fix' }))['lint']).toBe('eslint')
  expect((await commands({ lint: 'turbo run lint -- --ignore-pattern *.gen.ts' }))['lint']).toBe(
    'eslint',
  )
})

it('hands the words to the script body, never its hooks', async () => {
  const c = await commands(
    { lint: 'turbo run lint -- --cache' },
    { prelint: 'echo pre', lint: 'eslint' },
  )
  expect(c['lint']).toEndWith('\nvx_script --cache')
})

it('keeps the event a script reads when words are forwarded', async () => {
  const t = await tasks(
    { lint: 'turbo run lint -- --cache' },
    { lint: 'echo $npm_lifecycle_event' },
  )
  expect(t['lint']?.['command']).toBe('echo $npm_lifecycle_event --cache')
  expect(JSON.stringify(t['lint']?.['env'])).toContain('npm_lifecycle_event')
})
