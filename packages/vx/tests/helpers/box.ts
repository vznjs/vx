// One sandboxed task of one project, run and told: what most sandbox
// regression tests need.
import { readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { onNotice } from '../../src/util/index.js'
import { run } from './orchestrator.js'
import { addProject, makeWorkspace } from './workspace.js'

export interface TaskMore {
  /** Beside `allow` in `exec.sandbox`. */
  sandbox?: object
  /** `exec.env`. */
  env?: object
  /** The workspace as given to vx, where it is not `root`. */
  cwd?: string
  /** Beside `exec` in the task: `inputs`, `outputs`, `cache`. */
  task?: object
}

export interface Box {
  root: string
  dir: string
  /** Runs `command` as `app#t` under `allow`. */
  task(command: string, allow: object, more?: TaskMore): Promise<BoxRun>
  read(file: string): string | undefined
}

export interface BoxRun {
  status: string | undefined
  /** What the task printed. */
  out: string
  /** What vx said beside it. */
  said: string
  /** The sandbox's own report. */
  lines: readonly string[]
  fix: unknown
}

export async function makeBox(
  files: Record<string, string> = {},
  others: Record<string, { files?: Record<string, string>; config?: string }> = {},
): Promise<Box> {
  const root = realpathSync(await makeWorkspace({ prefix: 'vx-box-' }))
  for (const [name, spec] of Object.entries(others)) await addProject(root, name, spec)
  const dir = await addProject(root, 'app', { files })
  return {
    root,
    dir,
    async task(command, allow, more = {}) {
      const exec = { command, env: more.env, sandbox: { ...more.sandbox, allow } }
      const config = { tasks: { t: { ...more.task, exec } } }
      await Bun.write(path.join(dir, 'vx.config.mjs'), `export default ${JSON.stringify(config)}\n`)
      let out = ''
      const say = (_: unknown, s: string): void => void (out += s)
      let said = ''
      const status = (line: string): void => void (said += `${line}\n`)
      const log = { status, taskStdout: say, taskStderr: say, taskComplete() {} }
      const back = onNotice((n) => status(n.text))
      const r = await run({ cwd: more.cwd ?? root, tasks: ['app#t'], log }).finally(back)
      const o = r.outcomes.find((x) => x.node.id === 'app#t')
      return {
        status: o?.status,
        out,
        said,
        lines: o?.sandbox?.lines ?? [],
        fix: o?.sandbox?.fix,
      }
    },
    read(file) {
      try {
        return readFileSync(path.join(dir, file), 'utf8')
      } catch {
        return undefined
      }
    },
  }
}
