// A task that shells out to `vx run` in its own workspace is refused: a
// loop back to itself forks a run per run without bound, and a nested
// run that terminates is still invisible to the outer graph (schedule,
// concurrency budget, cache key). `taskEnv` marks every child with the
// workspace root and the task id (exec/env.ts); `run()` refuses when the
// root it resolves is the one already running it. The e2e shape is the
// only honest one — an in-process `run()` cannot fork. The control is
// what must keep working: vx driving a DIFFERENT workspace from a task
// (a fixture suite, a benchmark).

import { rm, symlink } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { workspaceWith } from './helpers/local-workspace.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'
import { vx } from './helpers/vx.js'

const BIN = path.resolve(import.meta.dir, 'helpers', 'vx-locked.ts')
const VX = `${process.execPath} ${BIN}`

const runVx = (root: string, args: string[], env: Record<string, string> = {}) =>
  vx(root, ['run', ...args], { env })

describe('vx run inside a task', () => {
  let root: string
  let other: string
  beforeEach(async () => {
    root = await makeWorkspace({ prefix: 'vx-recurse-' })
    other = await makeWorkspace({ prefix: 'vx-recurse-other-' })
    await addProject(
      other,
      'lib',
      `
        export default { tasks: { hello: { exec: { command: 'echo hello from other' } } } }
      `,
    )
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
    await rm(other, { recursive: true, force: true })
  })

  it("is refused in the task's own workspace, naming the task", async () => {
    await addProject(
      root,
      'app',
      `
        export default {
          tasks: {
            loop: { exec: { command: '${VX} run loop --all' } },
          },
        }
      `,
    )
    const r = await runVx(root, ['loop', '--all'])
    expect(r.code).toBe(1)
    expect(r.text).toContain('task app#loop runs `vx run` inside its own workspace')
    expect(r.text).toContain('dependsOn')
  }, 30_000)

  it('is refused when it terminates too — ci calling `vx run lint` is a run the outer graph cannot see', async () => {
    await addProject(
      root,
      'app',
      `
        export default {
          tasks: {
            lint: { exec: { command: 'echo lint' } },
            ci: { exec: { command: '${VX} run lint --all' } },
          },
        }
      `,
    )
    const r = await runVx(root, ['ci', '--all'])
    expect(r.code).toBe(1)
    expect(r.text).toContain('task app#ci runs `vx run` inside its own workspace')
  }, 30_000)

  // A pipeline is a run too: the refusal named `vx run`, which the task's
  // command never typed.
  it('names vx pipeline when a pipeline task runs one', async () => {
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      workspaceWith(`pipelines: { outer: { tasks: ['ci'] }, inner: { tasks: ['lint'] } }`),
    )
    await addProject(
      root,
      'app',
      `
        export default {
          tasks: {
            lint: { exec: { command: 'echo lint' } },
            ci: { exec: { command: '${VX} pipeline inner' } },
          },
        }
      `,
    )
    const r = await vx(root, ['pipeline', 'outer'])
    expect(r.code).toBe(1)
    expect(r.text).toContain('task app#ci runs `vx pipeline` inside its own workspace')
  }, 30_000)

  // `vx watch` in a task of its own workspace: the refusal was a failed
  // cycle, and the watch waited for an edit that could never fix it, so
  // the outer task (and the CI job) never ended.
  it('refuses vx watch and exits, never watching', async () => {
    await addProject(
      root,
      'app',
      `export default { tasks: { lint: { exec: { command: 'echo lint' } } } }`,
    )
    const r = await vx(root, ['watch', 'lint', '--all'], {
      env: { VX_RUN_WORKSPACE: root, VX_RUN_TASK: 'app#dev' },
    })
    expect(r.text).toContain('task app#dev runs `vx watch` inside its own workspace')
    expect(r.text).not.toContain('watching')
    expect(r.code).toBe(1)
  }, 30_000)

  // A task following its own run: the run waited on the task, and each
  // line the task printed came back to it as the run's output, without bound.
  it('refuses vx last --live --follow of its own run', async () => {
    await addProject(
      root,
      'app',
      `export default { tasks: { lint: { exec: { command: 'echo lint' } } } }`,
    )
    const r = await vx(root, ['last', '--live', '--follow'], {
      env: { VX_RUN_WORKSPACE: root, VX_RUN_TASK: 'app#watcher' },
    })
    expect(r.text).toContain('task app#watcher follows the run it is part of')
    expect(r.code).toBe(1)
  }, 30_000)

  // An outer run started at a root reached through a symlink (`run({ cwd })`,
  // macOS's /var/folders) marks its tasks with that spelling, and the inner
  // vx resolves its root from the canonical cwd: compared as strings, the
  // two missed and the nested run went ahead.
  it('is refused when the outer run named its root through a symlink', async () => {
    await addProject(
      root,
      'app',
      `export default { tasks: { lint: { exec: { command: 'echo lint' } } } }`,
    )
    const link = `${root}-link`
    await symlink(root, link)
    try {
      const r = await runVx(root, ['lint', '--all'], {
        VX_RUN_WORKSPACE: link,
        VX_RUN_TASK: 'app#ci',
      })
      expect(r.text).toContain('task app#ci runs `vx run` inside its own workspace')
      expect(r.code).toBe(1)
      const away = await runVx(root, ['lint', '--all'], {
        VX_RUN_WORKSPACE: other,
        VX_RUN_TASK: 'app#ci',
      })
      expect(away.text).not.toContain('inside its own workspace')
      expect(away.code).toBe(0)
    } finally {
      await rm(link, { force: true })
    }
  }, 30_000)

  // A terminal, an editor or `tmux` a task opened outlives the run and keeps
  // its variables: every `vx run` in it was refused for good.
  it('is allowed once the vx that started the task is gone', async () => {
    await addProject(
      root,
      'app',
      `export default { tasks: { lint: { exec: { command: 'echo lint' } } } }`,
    )
    const gone = Bun.spawn(['true'])
    await gone.exited
    const from = (pid: number) => ({
      VX_RUN_WORKSPACE: root,
      VX_RUN_TASK: 'app#term',
      VX_RUN_TREE: `${pid}.x.1`,
    })
    const after = await runVx(root, ['lint', '--all'], from(gone.pid))
    expect([after.code, after.text]).toEqual([0, expect.not.stringContaining('inside its own')])
    const during = await runVx(root, ['lint', '--all'], from(process.pid))
    expect([during.code, during.text]).toEqual([1, expect.stringContaining('inside its own')])
  }, 30_000)

  // An empty marker is unset, as every empty VX_* variable is: resolved,
  // '' named the cwd, so a run from the root was refused as nested (and
  // the run lock's check refused it the same way).
  it('an empty VX_RUN_WORKSPACE is no outer run', async () => {
    await addProject(
      root,
      'app',
      `export default { tasks: { lint: { exec: { command: 'echo lint' } } } }`,
    )
    const r = await runVx(root, ['lint', '--all'], { VX_RUN_WORKSPACE: '', VX_RUN_TASK: '' })
    expect(r.text).not.toContain('inside')
    expect(r.code).toBe(0)
  }, 30_000)

  it('a task that runs another vx verb in its own workspace is untouched (control)', async () => {
    await addProject(
      root,
      'app',
      `
        export default {
          tasks: {
            build: { exec: { command: 'echo built' } },
            audit: { exec: { command: '${VX} show' } },
          },
        }
      `,
    )
    const r = await runVx(root, ['audit', '--all'])
    expect(r.text).not.toContain('inside its own workspace')
    expect(r.code).toBe(0)
  }, 30_000)

  it('drives a different workspace from a task (control)', async () => {
    await addProject(
      root,
      'app',
      `
        export default {
          tasks: {
            bench: { exec: { command: 'cd ${other} && ${VX} run hello --all' } },
          },
        }
      `,
    )
    const r = await runVx(root, ['bench', '--all'])
    expect(r.text).not.toContain('inside its own workspace')
    expect(r.code).toBe(0)
  }, 30_000)
})
