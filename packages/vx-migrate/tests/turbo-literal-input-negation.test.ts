// Without `$TURBO_DEFAULT$`, Turbo keys a file its `inputs` name literally
// whatever the `!`s (turbo 2.11.13 keys src/sub/y.ts beside `!src/sub/**`,
// and src/x.ts beside `!src/x.ts`). A vx `!` subtracts wherever it sits, so
// mapped as written an edit to that file replayed a stale hit. Beside
// `$TURBO_DEFAULT$` the `!` wins in Turbo too, and stays.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import type { PackageMeta } from '../src/packages.js'
import { mapTurboWorkspace } from '../src/turbo/turbo-map.js'

const mapped = async (inputs: string[], globalDependencies?: string[]) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'vx-turbo-literal-neg-'))
  try {
    const app = path.join(dir, 'packages', 'app')
    await mkdir(path.join(app, 'src', 'sub'), { recursive: true })
    await writeFile(path.join(app, 'src', 'sub', 'y.ts'), 'y\n')
    await writeFile(path.join(app, 'src', 'x.ts'), 'x\n')
    await writeFile(path.join(dir, 'tsconfig.json'), '{}\n')
    await writeFile(
      path.join(dir, 'turbo.json'),
      JSON.stringify({ globalDependencies, tasks: { t: { inputs } } }),
    )
    const meta: PackageMeta = {
      name: 'app',
      dir: app,
      packageJson: { name: 'app', scripts: { t: 'echo t' } } as never,
      configPath: null,
    }
    const m = await mapTurboWorkspace(dir, [meta], { splice: (_k, v) => v, persistentTodo: 'P' })
    return (
      m.projects[0]!.tasks[0]!.task as { inputs: { files: unknown; workspaceFiles?: unknown } }
    ).inputs
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const filesOf = async (inputs: string[]) => (await mapped(inputs)).files

describe('turbo-map: a `!` taking back a file named literally', () => {
  it('is dropped without $TURBO_DEFAULT$', async () => {
    expect(await filesOf(['src/**', 'src/sub/y.ts', '!src/sub/**'])).toEqual([
      'src/**',
      'src/sub/y.ts',
      'package.json',
    ])
    expect(await filesOf(['./src/x.ts', '!src/x.ts'])).toEqual(['src/x.ts', 'package.json'])
  })

  it('stays when it takes back no file named literally', async () => {
    expect(await filesOf(['src/**', 'src/x.ts', '!src/sub/**'])).toEqual([
      'src/**',
      'src/x.ts',
      '!src/sub/**',
      'package.json',
    ])
  })

  it('stays beside $TURBO_DEFAULT$, where Turbo applies it', async () => {
    expect(await filesOf(['$TURBO_DEFAULT$', 'src/x.ts', '!src/x.ts'])).toEqual([
      '**/*',
      '!src/x.ts',
    ])
  })

  it('is dropped among `$TURBO_ROOT$/` inputs and globalDependencies too', async () => {
    expect(
      (await mapped(['src/**', '$TURBO_ROOT$/tsconfig.json', '!$TURBO_ROOT$/*.json']))
        .workspaceFiles,
    ).toEqual(['tsconfig.json'])
    expect((await mapped(['src/**'], ['tsconfig.json', '!*.json'])).workspaceFiles).toEqual([
      'tsconfig.json',
    ])
  })
})
