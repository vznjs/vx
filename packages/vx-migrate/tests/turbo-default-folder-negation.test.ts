// Beside `$TURBO_DEFAULT$`, Turbo matches a `!` against file paths only:
// `!src/gen` takes back no file under that folder (turbo 2.11.13 keys
// src/gen/a.ts). Core reads the literal as its whole tree, so an edit under
// it replayed a stale hit. Without `$TURBO_DEFAULT$`, Turbo's walk prunes the
// folder, as core does, and the `!` stays.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import type { PackageMeta } from '../src/packages.js'
import { mapTurboWorkspace } from '../src/turbo/turbo-map.js'

const filesOf = async (inputs: string[]) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'vx-turbo-folder-neg-'))
  try {
    const app = path.join(dir, 'packages', 'app')
    await mkdir(path.join(app, 'src', 'gen'), { recursive: true })
    await writeFile(path.join(app, 'src', 'gen', 'a.ts'), 'a\n')
    await writeFile(path.join(app, 'README.md'), 'r\n')
    await writeFile(path.join(dir, 'turbo.json'), JSON.stringify({ tasks: { t: { inputs } } }))
    const meta: PackageMeta = {
      name: 'app',
      dir: app,
      packageJson: { name: 'app', scripts: { t: 'echo t' } } as never,
      configPath: null,
    }
    const m = await mapTurboWorkspace(dir, [meta], { splice: (_k, v) => v, persistentTodo: 'P' })
    return (m.projects[0]!.tasks[0]!.task as { inputs: { files: unknown } }).inputs.files
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

describe('turbo-map: a `!` naming a folder beside $TURBO_DEFAULT$', () => {
  it('is dropped, and a `!` naming a file stays', async () => {
    expect(
      await filesOf(['$TURBO_DEFAULT$', '!src/gen', '!./src/gen', '!src/x/', '!README.md']),
    ).toEqual(['**/*', '!README.md'])
  })

  it('stays without $TURBO_DEFAULT$, where Turbo prunes the folder', async () => {
    expect(await filesOf(['src/**', '!src/gen'])).toEqual(['src/**', '!src/gen', 'package.json'])
  })
})
