// A sandbox violation line is the path the task tried, as it spelled it:
// a task that wrote under a name built from a secret saw `***` in its own
// stderr and the value in the SANDBOX VIOLATIONS section and the
// telemetry outcome beside it (L-11).
import { realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { outcomeLabel, projectOutcome } from '../src/report/events.js'
import { run } from './helpers/orchestrator.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const available = await sandboxAvailable('sandbox violation secret mask test')
const quiet = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }
const REFUSED =
  'vx: the sandbox refused writes outside the project, which are not reported as violations:'
const grant = (file: string) =>
  `If the task needs one, grant it, e.g. \`allow: { write: ['../${file}'] }\`.`

// Linux: macOS logs the record late or not at all.
describe.skipIf(!available || process.platform !== 'linux')('a violation line', () => {
  let root: string
  beforeEach(async () => {
    root = realpathSync(await makeWorkspace({ prefix: 'vx-violation-mask-' }))
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  const lines = async (name: string) => {
    await addProject(root, 'app', {
      config: `export default { tasks: { t: { exec: {
        command: 'echo x > ../out-$${name}',
        env: { define: { ${name}: 'definedvalue77' } },
        sandbox: { allow: { read: ['.'] } },
      } } } }\n`,
    })
    const r = await run({ cwd: root, tasks: ['t'], log: quiet })
    return r.outcomes[0]?.sandbox?.lines
  }

  it('masks a secret in the path it names', async () => {
    expect(await lines('DEPLOY_KEY')).toEqual([
      `${REFUSED} ${root}/packages/out-***. ${grant('out-***')}`,
    ])
  })

  it('CONTROL: a value under a plain name is printed as the task spelled it', async () => {
    expect(await lines('OUT_NAME')).toEqual([
      `${REFUSED} ${root}/packages/out-definedvalue77. ${grant('out-definedvalue77')}`,
    ])
  })
})

// A violation is a missing grant, not a flake: a task that broke its
// sandbox on one attempt and not the next (Next reads its own
// `src/package.json` only now and then) passed its retry and was cached
// green, the grant never named (2026-12-14).
describe.skipIf(!available || process.platform !== 'linux')('a violation', () => {
  let root: string
  beforeEach(async () => {
    root = realpathSync(await makeWorkspace({ prefix: 'vx-violation-retry-' }))
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  const once = async (command: string) => {
    await addProject(root, 'p', {
      config: `export default { tasks: { build: { exec: {
        command: '${command}',
        retries: 1,
        sandbox: { allow: { write: ['state/'] } },
      } } } }\n`,
      files: { 'state/.keep': '' },
    })
    const r = await run({ cwd: root, tasks: ['build'], log: quiet })
    const o = r.outcomes[0]!
    return [o.status, o.attempts?.count ?? 1]
  }

  it('fails the task with no retry', async () => {
    expect(
      await once(
        'if [ ! -e state/f ]; then : > state/f; echo bad > undeclared; exit 0; fi; echo OUT2',
      ),
    ).toEqual(['failed', 1])
  })

  it('CONTROL: a plain failure is retried', async () => {
    expect(await once('if [ ! -e state/f ]; then : > state/f; exit 1; fi; echo OUT2')).toEqual([
      'success',
      2,
    ])
  })
})

// A shell that exited 0 and failed on a refused read alone was labelled
// `failed (exit 1, 1 sandbox violation)`: the reader looked for a command
// failure that never happened.
describe.skipIf(!available || process.platform !== 'linux')('an exit 0 the sandbox failed', () => {
  let root: string
  beforeEach(async () => {
    root = realpathSync(await makeWorkspace({ prefix: 'vx-violation-exit0-' }))
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  const label = async (command: string) => {
    await addProject(root, 'p', {
      config: `export default { tasks: { build: { exec: {
        command: '${command}',
        sandbox: { allow: { read: ['src/'] } },
      } } } }\n`,
      files: { 'src/a': 'a', 'notes.md': 'n' },
    })
    const r = await run({ cwd: root, tasks: ['build'], log: quiet })
    return outcomeLabel(projectOutcome(r.outcomes[0]!))
  }

  it('says the command exited 0', async () => {
    expect(await label('cat notes.md; true')).toBe('failed (exited 0, 1 sandbox violation)')
  })

  it('CONTROL: a command that failed keeps its exit', async () => {
    expect(await label('cat notes.md')).toBe('failed (exit 1, 1 sandbox violation)')
  })
})
