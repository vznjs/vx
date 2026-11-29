// Turbo restores an output file named literally whatever the `!`s (turbo
// 2.11.13 restores dist/cache/c.js beside `!dist/cache/**`). A vx `!`
// subtracts wherever it sits, so mapped as written a hit left the file
// missing. The `!` is dropped instead: the task saves that folder too.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import type { PackageMeta } from '../src/packages.js'
import { mapTurboWorkspace } from '../src/turbo/turbo-map.js'

const outputsOf = async (outputs: string[]) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'vx-turbo-literal-out-'))
  try {
    const app = path.join(dir, 'packages', 'app')
    await mkdir(app, { recursive: true })
    await writeFile(path.join(dir, 'turbo.json'), JSON.stringify({ tasks: { t: { outputs } } }))
    const meta: PackageMeta = {
      name: 'app',
      dir: app,
      packageJson: { name: 'app', scripts: { t: 'echo t' } } as never,
      configPath: null,
    }
    const m = await mapTurboWorkspace(dir, [meta], { splice: (_k, v) => v, persistentTodo: 'P' })
    const out = (
      m.projects[0]!.tasks[0]!.task as { outputs: { files: unknown[]; workspaceFiles?: unknown[] } }
    ).outputs
    return [...out.files, ...(out.workspaceFiles ?? []).map((f) => `ws:${String(f)}`)]
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

describe('turbo-map: a `!` output taking back a file named literally', () => {
  it('is dropped', async () => {
    expect(await outputsOf(['dist/**', '!dist/cache/**', 'dist/cache/c.js'])).toEqual([
      'dist/**',
      'dist/cache/c.js',
    ])
    expect(await outputsOf(['dist/a.js', '!dist/a.js'])).toEqual(['dist/a.js'])
  })

  it('stays when it takes back no file named literally', async () => {
    expect(await outputsOf(['dist/**', '!dist/**/*.map', 'dist/a.js'])).toEqual([
      'dist/**',
      'dist/a.js',
      '!dist/**/*.map',
    ])
  })

  it('is dropped among `$TURBO_ROOT$/` outputs too', async () => {
    expect(
      await outputsOf([
        '$TURBO_ROOT$/out/**',
        '!$TURBO_ROOT$/out/sub/**',
        '$TURBO_ROOT$/out/sub/f',
      ]),
    ).toEqual(['ws:out/**', 'ws:out/sub/f'])
  })
})
