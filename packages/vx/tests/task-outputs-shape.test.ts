// A task's `outputs` and its `inputs.stability` sit beside `cache`, which is
// only the switch: `cache: true`. Each key lives with what it describes, so
// neither needs the other: an uncached task declares outputs too (what its
// dependants read).
import { describe, expect, it } from 'bun:test'
import type { WorkspaceConfig } from '../src/config.js'
import { validateProjectConfig, validateWorkspace } from '../src/workspace/config-schema.js'

const WS = '/ws/.vx/workspace.ts'
const CFG = '/ws/pkg/vx.config.ts'

function refusal(validate: () => void): string | null {
  try {
    validate()
    return null
  } catch (err) {
    expect((err as Error).name).toBe('UserError')
    return (err as Error).message
  }
}
const task = (t: unknown) => refusal(() => validateProjectConfig({ tasks: { t } } as never, CFG))
const workspace = (w: unknown) => refusal(() => validateWorkspace(w as WorkspaceConfig, WS))

const BUILD = { exec: { command: 'x' }, inputs: { files: ['src/**'] } }

describe('cache is the switch; outputs and stability sit beside it', () => {
  it('loads outputs, inputs.stability and cache: true', () => {
    expect(
      task({
        exec: { command: 'x' },
        inputs: { files: ['src/**'], stability: { strategy: 'mutable', severity: 'error' } },
        outputs: { files: ['dist/**'], clean: false },
        cache: true,
      }),
    ).toBeNull()
  })

  it('cache is true or false', () => {
    const must = `${CFG}: tasks.t.cache must be true or false`
    for (const c of [{}, { outputs: { files: ['dist/**'] } }, 'yes', null]) {
      expect(task({ ...BUILD, outputs: { files: ['dist/**'] }, cache: c })).toBe(must)
    }
    // `false` is no cache, as absent is.
    expect(task({ ...BUILD, cache: false })).toBeNull()
    expect(task({ ...BUILD, outputs: { files: ['dist/**'] }, cache: false })).toBeNull()
  })

  it('cache: true needs outputs', () => {
    expect(task({ ...BUILD, cache: true })).toBe(
      `${CFG}: tasks.t: \`cache\` needs \`outputs\` — what the task produces, \`outputs: { files: [...] }\` (\`[]\` for none)`,
    )
  })

  it('outputs and inputs.stability load without cache', () => {
    expect(task({ ...BUILD, outputs: { files: ['dist/**'] } })).toBeNull()
    expect(
      task({ exec: { command: 'x' }, inputs: { files: [], stability: { strategy: 'mutable' } } }),
    ).toBeNull()
    expect(task({ exec: { command: 'x' }, outputs: { files: ['dist/**'] } })).toBeNull()
  })

  it('outputs are still checked without cache', () => {
    expect(task({ exec: { command: 'x' }, outputs: { files: ['/abs/**'] } })).toContain(
      'tasks.t.outputs.files: absolute paths are not allowed',
    )
    expect(task({ exec: { command: 'x' }, outputs: { clean: false } })).toBe(
      `${CFG}: tasks.t.outputs needs \`files\` — what the task writes, \`outputs: { files: [...] }\` (\`[]\` for none)`,
    )
    expect(task({ exec: { command: 'x' }, outputs: { files: 'dist/**' } })).toBe(
      `${CFG}: tasks.t.outputs.files must be an array of glob strings`,
    )
  })

  it('inputs with no files name the missing field, not its type', () => {
    expect(task({ exec: { command: 'x' }, inputs: { env: ['CI'] } })).toBe(
      `${CFG}: tasks.t.inputs needs \`files\` — the project files its key reads, \`inputs: { files: [...] }\` (\`[]\` for none)`,
    )
    expect(task({ exec: { command: 'x' }, inputs: { files: 'src/**' } })).toBe(
      `${CFG}: tasks.t.inputs.files must be an array of glob strings`,
    )
  })

  it('outputs name files only: vx installs no tools, so no bin or mount', () => {
    for (const field of ['bin', 'mount']) {
      expect(
        task({ exec: { command: 'x' }, outputs: { files: ['out/**'], [field]: 'out/bin' } }),
      ).toContain(`tasks.t.outputs has unknown field "${field}"`)
    }
  })

  it('a group task declares neither: it runs no command', () => {
    expect(task({ dependsOn: ['a'], outputs: { files: [] } })).toBe(
      `${CFG}: tasks.t.outputs needs \`exec\` — a task with no command writes nothing`,
    )
    expect(task({ inputs: { files: ['src/**'], stability: { strategy: 'mutable' } } })).toBe(
      `${CFG}: tasks.t.inputs.stability needs \`exec\` — a task with no command runs nothing that could write its inputs`,
    )
  })

  it('the workspace default sits at inputs.stability and outputs.clean', () => {
    expect(
      workspace({ inputs: { stability: { strategy: 'mutable' } }, outputs: { clean: false } }),
    ).toBeNull()
    expect(workspace({ cache: { inputStability: { strategy: 'mutable' } } })).toContain(
      '`cache` has unknown field "inputStability"',
    )
    expect(workspace({ cache: { outputs: { clean: false } } })).toContain(
      '`cache` has unknown field "outputs"',
    )
  })
})
