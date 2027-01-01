// `exec.platforms`: a task runs on a machine it lists. Off one, a local run
// skips it and what depends on it, green; CI and an executor that routes by
// platform refuse the run before any task starts (2026-10-23).
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Cache } from '../src/cache/index.js'
import { hostPlatform } from '../src/exec/index.js'
import { exitCodeOf } from '../src/graph/index.js'
import { type Logger } from '../src/report/index.js'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { lock, planRun, run } from './helpers/orchestrator.js'
import { formatPlanJson, formatPlanText } from '../src/cli/plan-format.js'
import { pluginSource } from './helpers/plugin.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const HOST = hostPlatform()
const OTHER = HOST === 'linux-x64' ? 'darwin-arm64' : 'linux-x64'
const CI_VARS = ['CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'BUILDKITE', 'CIRCLECI']

const CONFIG = `export default {
  tasks: {
    other: { exec: { command: 'touch other.txt', platforms: ['${OTHER}'] } },
    after: { dependsOn: ['other'], exec: { command: 'touch after.txt' } },
    here: { exec: { command: 'touch here.txt', platforms: ['${OTHER}', '${HOST}'] } },
  },
}
`

let root: string
let saved: Record<string, string | undefined>
beforeEach(async () => {
  root = await makeWorkspace({ prefix: 'vx-platforms-' })
  saved = Object.fromEntries(CI_VARS.map((k) => [k, process.env[k]]))
  for (const k of CI_VARS) delete process.env[k]
})
afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  await rm(root, { recursive: true, force: true })
})

function logger(lines: string[]): Logger {
  return {
    status: (m) => void lines.push(m),
    taskStdout() {},
    taskStderr: (_n, t) => void lines.push(t),
    taskComplete() {},
  }
}

describe('exec.platforms', () => {
  it('skips a task off its platforms, and its dependants, without failing the run', async () => {
    const dir = await addProject(root, 'app', CONFIG)
    const lines: string[] = []
    const r = await run({ cwd: dir, tasks: ['after', 'here'], log: logger(lines) })
    const by = new Map(r.outcomes.map((o) => [o.node.id, o]))
    expect(r.ok).toBe(true)
    expect(by.get('app#other')?.status).toBe('skipped')
    expect(by.get('app#other')?.otherPlatform).toEqual({ needs: [OTHER], host: HOST })
    // No failure blocked it: its exit is the platform skip's 0, not a failure's 1.
    const after = by.get('app#after')!
    expect([
      after.status,
      after.blockedBy,
      exitCodeOf(after),
      exitCodeOf(by.get('app#other')!),
    ]).toEqual(['skipped', 'app#other', 0, 0])
    expect(by.get('app#here')?.status).toBe('success')
    expect(await Bun.file(path.join(dir, 'other.txt')).exists()).toBe(false)
    expect(await Bun.file(path.join(dir, 'after.txt')).exists()).toBe(false)
    expect(lines.filter((l) => l.includes('skipped on'))).toEqual([
      `[vx] skipped on ${HOST}, with what depends on them: app#other needs ${OTHER}`,
    ])
  })

  // A start with no run behind it opened a single task's live frame
  // (`┌─ … $ cmd`) that nothing closed, above the skip's row. A skip
  // blocked upstream never starts either; observers already expect that.
  it('starts no task it skips off its platforms', async () => {
    const dir = await addProject(root, 'app', CONFIG)
    const events: string[] = []
    await run({
      cwd: dir,
      tasks: ['other'],
      log: {
        ...logger([]),
        taskStart: (n) => void events.push(`start ${n.id}`),
        taskComplete: (n, o) => void events.push(`${o.status} ${n.id}`),
      },
    })
    expect(events).toEqual(['skipped app#other'])
  })

  // A platform skip is no failure: its dependant skips with it, naming it,
  // and the run stays green.
  it('skips the dependants of a task off its platforms', async () => {
    const dir = await addProject(root, 'app', CONFIG)
    const r = await run({ cwd: dir, tasks: ['after', 'here'], log: logger([]) })
    const by = new Map(r.outcomes.map((o) => [o.node.id, o]))
    expect(r.ok).toBe(true)
    expect([by.get('app#after')?.status, by.get('app#after')?.blockedBy]).toEqual([
      'skipped',
      'app#other',
    ])
    expect(await Bun.file(path.join(dir, 'after.txt')).exists()).toBe(false)
  })

  it('refuses the run on CI before any task starts', async () => {
    const dir = await addProject(root, 'app', CONFIG)
    process.env['CI'] = 'true'
    const said = await run({ cwd: dir, tasks: ['after', 'here'], log: logger([]) }).then(
      () => 'ran',
      (e: Error) => e.message,
    )
    expect(said).toBe(
      `on CI every task runs or the run fails, and this task cannot run on ${HOST}:\n` +
        `  app#other needs ${OTHER}\n` +
        `run a target that holds only ${HOST} tasks, or one DTE run with a worker of each platform`,
    )
    expect(await Bun.file(path.join(dir, 'here.txt')).exists()).toBe(false)
  })

  // `--dry` previews the run: it said "would exec" for a task the run skips
  // and for what depends on it, and on CI it exited 0 where the run refuses.
  it('--dry plans the skip the run makes, and says why', async () => {
    const dir = await addProject(
      root,
      'app',
      CONFIG.replace('tasks: {', "tasks: {\n    all: { dependsOn: ['after', 'here'] },"),
    )
    const plan = await planRun({ cwd: dir, tasks: ['all'], log: logger([]) })
    const json = JSON.parse(formatPlanJson(plan)) as {
      tasks: { id: string; cacheStatus: string; otherPlatform?: unknown; blockedBy?: string }[]
    }
    expect(
      json.tasks
        .map((t) => ({
          id: t.id,
          cacheStatus: t.cacheStatus,
          ...(t.otherPlatform !== undefined ? { otherPlatform: t.otherPlatform } : {}),
          ...(t.blockedBy !== undefined ? { blockedBy: t.blockedBy } : {}),
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    ).toEqual([
      { id: 'app#after', cacheStatus: 'skipped', blockedBy: 'app#other' },
      { id: 'app#all', cacheStatus: 'skipped', blockedBy: 'app#other' },
      { id: 'app#here', cacheStatus: 'no-cache' },
      { id: 'app#other', cacheStatus: 'skipped', otherPlatform: { needs: [OTHER], host: HOST } },
    ])
    const text = formatPlanText(plan)
    expect(text.split('\n').filter((l) => l.includes('skipped'))).toEqual([
      expect.stringMatching(/^ {12}skipped — .* 0 — +app#after {2}blocked by app#other$/),
      expect.stringMatching(/^ {12}skipped — .* 1 — +app#other {2}needs /),
      '  tasks     3 planned · 1 no-cache · 2 skipped',
    ])
    expect(text).toContain('app#after  blocked by app#other')
  })

  it('--dry refuses on CI as the run does', async () => {
    const dir = await addProject(root, 'app', CONFIG)
    process.env['CI'] = 'true'
    const said = await planRun({ cwd: dir, tasks: ['after', 'here'], log: logger([]) }).then(
      () => 'planned',
      (e: Error) => e.message,
    )
    expect(said).toBe(
      `on CI every task runs or the run fails, and this task cannot run on ${HOST}:\n` +
        `  app#other needs ${OTHER}\n` +
        `run a target that holds only ${HOST} tasks, or one DTE run with a worker of each platform`,
    )
  })

  it('routes a task to an executor that runs one of its platforms, on that platform', async () => {
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource([
        pluginSource(
          'org/router',
          `{ executor() { return { name: 'router', capabilities: { remote: true, platforms: ['${OTHER}'] },
            accepts: (t) => t.taskId === 'app#other',
            execute(req) {
              require('node:fs').writeFileSync(require('node:path').join(req.cwd, 'routed.txt'), req.platform)
              return { exitCode: 0, durationMs: 1, stdout: '', stderr: '', violations: [] }
            } } } }`,
        ),
      ]),
    )
    const dir = await addProject(root, 'app', CONFIG)
    const r = await run({ cwd: dir, tasks: ['after'], log: logger([]), handleSignals: false })
    expect(r.outcomes.map((o) => `${o.node.id} ${o.status}`).sort()).toEqual([
      'app#after success',
      'app#other success',
    ])
    expect(await Bun.file(path.join(dir, 'routed.txt')).text()).toBe(OTHER)
  })

  it('refuses a task no executor runs on a platform it lists', async () => {
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource([
        pluginSource(
          'org/router',
          `{ executor() { return { name: 'router', capabilities: { remote: true, platforms: ['${HOST}'] },
            execute() { return { exitCode: 0, durationMs: 1, stdout: '', stderr: '', violations: [] } } } } }`,
        ),
      ]),
    )
    const dir = await addProject(root, 'app', CONFIG)
    const said = await run({ cwd: dir, tasks: ['other'], log: logger([]) }).then(
      () => 'ran',
      (e: Error) => e.message,
    )
    expect(said).toBe(
      `no executor runs this task on a platform it lists (this machine is ${HOST}; executors run ${HOST}):\n` +
        `  app#other needs ${OTHER}\n` +
        `give the executor a worker of each platform listed`,
    )
  })

  it('refuses an executor whose platforms are not platforms', async () => {
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource([
        pluginSource(
          'org/router',
          `{ executor() { return { name: 'router', capabilities: { platforms: ['win32-x64'] }, execute() {} } } }`,
        ),
      ]),
    )
    const dir = await addProject(root, 'app', CONFIG)
    const said = await run({ cwd: dir, tasks: ['here'], log: logger([]) }).then(
      () => 'ran',
      (e: Error) => e.message,
    )
    expect(said).toBe(
      `plugin 'org/router' returned executor 'router' with capabilities.platforms ["win32-x64"]: it must be a non-empty array of linux-x64, linux-arm64, darwin-x64, darwin-arm64`,
    )
  })

  it('refuses a platform vx does not know at lock time', async () => {
    await addProject(
      root,
      'app',
      `export default { tasks: { t: { exec: { command: 'true', platforms: ['win32-x64'] } } } }`,
    )
    const said = await lock(root).then(
      () => 'locked',
      (e: Error) => e.message,
    )
    expect(said).toContain(
      'tasks.t.exec.platforms must be a non-empty array of distinct platforms, each one of linux-x64, linux-arm64, darwin-x64, darwin-arm64',
    )
  })
})

describe('exec.worker', () => {
  /** An exclusive executor with worker types `types`, writing the type and platform each task runs on. */
  const typed = (types: string): string =>
    localWorkspaceSource([
      pluginSource(
        'org/typed',
        `{ executor() { return { name: 'typed', capabilities: { remote: true, exclusive: true,
          platforms: ['${HOST}', '${OTHER}'] }, distribution: { workers: ${types} },
          execute(req) {
            require('node:fs').writeFileSync(require('node:path').join(req.cwd, req.taskId.split('#')[1] + '.txt'), req.worker + ' ' + (req.platform ?? '-'))
            return { exitCode: 0, durationMs: 1, stdout: '', stderr: '', violations: [] }
          } } } }`,
      ),
    ])
  const TASKS = `export default {
  tasks: {
    e2e: { exec: { command: 'true', worker: 'ubuntu' } },
    plain: { exec: { command: 'true' } },
    mac: { exec: { command: 'true', platforms: ['${OTHER}'] } },
  },
}
`

  it('runs a task on the type it names, and any other on the first type that fits', async () => {
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      typed(`[['alpine', ['${HOST}']], ['ubuntu', ['${HOST}']], ['mac', ['${OTHER}']]]`),
    )
    const dir = await addProject(root, 'app', TASKS)
    const r = await run({
      cwd: dir,
      tasks: ['e2e', 'plain', 'mac'],
      log: logger([]),
      handleSignals: false,
    })
    expect(r.ok).toBe(true)
    const read = (t: string): Promise<string> => Bun.file(path.join(dir, `${t}.txt`)).text()
    expect([await read('e2e'), await read('plain'), await read('mac')]).toEqual([
      'ubuntu -',
      'alpine -',
      `mac ${OTHER}`,
    ])
  })

  it('refuses a type the executor does not have before any task starts', async () => {
    await Bun.write(path.join(root, '.vx/workspace.mjs'), typed(`[['alpine', ['${HOST}']]]`))
    const dir = await addProject(root, 'app', TASKS)
    const said = await run({ cwd: dir, tasks: ['e2e'], log: logger([]) }).then(
      () => 'ran',
      (e: Error) => e.message,
    )
    expect(said).toBe(
      `app#e2e would run on this machine, and plugin 'org/typed' (executor 'typed') runs every task elsewhere: ` +
        `it has no worker type 'ubuntu' that exec.worker names (types: alpine)`,
    )
  })

  it('refuses a type none of whose platforms the task lists', async () => {
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      typed(`[['ubuntu', ['${HOST}']], ['mac', ['${OTHER}']]]`),
    )
    const dir = await addProject(
      root,
      'app',
      `export default { tasks: { t: { exec: { command: 'true', worker: 'ubuntu', platforms: ['${OTHER}'] } } } }`,
    )
    const said = await run({ cwd: dir, tasks: ['t'], log: logger([]) }).then(
      () => 'ran',
      (e: Error) => e.message,
    )
    expect(said).toContain(
      `its worker type 'ubuntu' runs ${HOST}, and exec.platforms asks for ${OTHER}`,
    )
  })

  describe('of a server binds the task it starts beside', () => {
    const TYPES = `[['alpine', ['${HOST}']], ['ubuntu', ['${HOST}']], ['mac', ['${OTHER}']]]`
    /** Where `t` ran behind a server, or what the run said. */
    const behind = async (server: string, t = ''): Promise<string> => {
      await Bun.write(
        path.join(root, '.vx/workspace.mjs'),
        typed(TYPES).replace('exclusive: true', 'exclusive: true, servers: true'),
      )
      const dir = await addProject(
        root,
        'app',
        `export default { tasks: {
          s: { exec: { command: 'sleep 9', persistent: { readyWhen: 'UP' }, ${server} } },
          g: { dependsOn: ['s'] },
          t: { dependsOn: ['g'], exec: { command: 'true', ${t} } } } }`,
      )
      return run({ cwd: dir, tasks: ['t'], log: logger([]), handleSignals: false }).then(
        () => Bun.file(path.join(dir, 't.txt')).text(),
        (e: Error) => e.message,
      )
    }

    it('to its worker type and platforms', async () => {
      expect(await behind(`worker: 'ubuntu'`)).toBe('ubuntu -')
      expect(await behind(`platforms: ['${OTHER}']`)).toBe(`mac ${OTHER}`)
      expect(await behind(`platforms: ['${OTHER}']`, `platforms: ['${HOST}', '${OTHER}']`)).toBe(
        `mac ${OTHER}`,
      )
    })

    it('and leaves its key as on one machine', async () => {
      const dir = await addProject(
        root,
        'app',
        `export default { tasks: {
          s: { exec: { command: 'echo UP; sleep 9', persistent: { readyWhen: 'UP' }, platforms: ['${HOST}'] }, inputs: { files: ['conf'] } },
          t: { dependsOn: ['s'], exec: { command: 'true' }, inputs: { files: ['in'] }, outputs: { files: [] }, cache: true } } }`,
      )
      const hash = async (workspace: string): Promise<string | undefined> => {
        await Bun.write(path.join(root, '.vx/workspace.mjs'), workspace)
        const r = await run({ cwd: dir, tasks: ['t'], log: logger([]), handleSignals: false })
        return r.outcomes.find((o) => o.node.id === 'app#t')?.hash
      }
      const here = await hash(localWorkspaceSource([]))
      expect(here).toBeString()
      expect(
        await hash(typed(TYPES).replace('exclusive: true', 'exclusive: true, servers: true')),
      ).toBe(here)
    })

    it('and refuses the run where no worker fits both', async () => {
      const why = (asks: string): string =>
        `app#t would run on this machine, and plugin 'org/typed' (executor 'typed') runs every task elsewhere: ` +
        `a server starts on the worker of the task that needs it, and no worker fits all of them: ${asks}; ` +
        `it has alpine (${HOST}), ubuntu (${HOST}), mac (${OTHER})`
      expect(await behind(`worker: 'nope'`)).toBe(why(`app#s names exec.worker 'nope'`))
      expect(await behind(`worker: 'ubuntu'`, `worker: 'alpine'`)).toBe(
        why(`app#t names exec.worker 'alpine'; app#s names exec.worker 'ubuntu'`),
      )
      expect(await behind(`platforms: ['${OTHER}']`, `platforms: ['${HOST}']`)).toBe(
        why(`app#t names exec.platforms ${HOST}; app#s names exec.platforms ${OTHER}`),
      )
    })
  })

  it('is ignored on this machine', async () => {
    const dir = await addProject(
      root,
      'app',
      `export default { tasks: { t: { exec: { command: 'touch t.txt', worker: 'ubuntu' } } } }`,
    )
    const r = await run({ cwd: dir, tasks: ['t'], log: logger([]) })
    expect(r.ok).toBe(true)
    expect(await Bun.file(path.join(dir, 't.txt')).exists()).toBe(true)
  })

  it('refuses workers whose platforms the executor does not list', async () => {
    await Bun.write(
      path.join(root, '.vx/workspace.mjs'),
      localWorkspaceSource([
        pluginSource(
          'org/typed',
          `{ executor() { return { name: 'typed', capabilities: { platforms: ['${HOST}'] }, distribution: { workers: [['mac', ['${OTHER}']]] }, execute() {} } } }`,
        ),
      ]),
    )
    const dir = await addProject(root, 'app', TASKS)
    const said = await run({ cwd: dir, tasks: ['plain'], log: logger([]) }).then(
      () => 'ran',
      (e: Error) => e.message,
    )
    expect(said).toContain(`plugin 'org/typed' returned executor 'typed' with distribution.workers`)
  })

  it('refuses a worker that is not a name at lock time', async () => {
    await addProject(
      root,
      'app',
      `export default { tasks: { t: { exec: { command: 'true', worker: '' } } } }`,
    )
    const said = await lock(root).then(
      () => 'locked',
      (e: Error) => e.message,
    )
    expect(said).toContain("tasks.t.exec.worker must be a worker type's name (or omitted)")
  })
})

describe('the platform in the key', () => {
  it('folds the platform a task runs on, and nothing for a task that names none', async () => {
    const cache = new Cache(path.join(root, 'cache'))
    try {
      const base = {
        taskId: 'a#b',
        vxVersion: '0.0.0',
        taskConfigHash: 'c',
        envValues: [],
        inputFiles: [],
        workspaceRoot: root,
        upstreamHashes: [],
      }
      const none = await cache.key(base)
      const host = await cache.key({ ...base, platform: HOST })
      const other = await cache.key({ ...base, platform: OTHER })
      expect(new Set([none, host, other]).size).toBe(3)
      expect(await cache.key(base)).toBe(none)
    } finally {
      cache.close()
    }
  })
})
