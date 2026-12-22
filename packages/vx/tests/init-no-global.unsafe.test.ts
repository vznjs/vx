// A machine whose global npm folder is root's (a system Node) could not use
// `vx init` at all: the global install failed first and init stopped there.
// The project's own vx is enough, so init goes on and says how to start it.
// `.unsafe`: the fake npm links @vzn/vx-lockfile from this repo.
import { chmodSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, expect, it } from 'bun:test'
import { BIN } from './helpers/vx.js'

const root = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'vx-init-no-global-')))
const registry = Bun.serve({ port: 0, fetch: () => Response.json({ version: '1.2.3' }) })
afterAll(async () => {
  await registry.stop(true)
  await rm(root, { recursive: true, force: true })
})

/** `vx init`, as release 1.2.3, in a new project; npm's global install fails. */
async function init(project: boolean): Promise<{ code: number; out: string; err: string }> {
  const dir = await mkdtemp(path.join(root, 'ws-'))
  const tools = path.join(dir, '.tools')
  await mkdir(tools)
  // There at the start: a source run's Bun remembers a folder it once missed.
  await mkdir(path.join(dir, 'node_modules', '@vzn'), { recursive: true })
  if (project) await writeFile(path.join(dir, 'package.json'), '{"name":"app","private":true}')
  await writeFile(path.join(dir, '.npmrc'), `registry=${registry.url.href}\n`)
  Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: dir })
  const lockfile = path.resolve(import.meta.dir, '..', '..', 'vx-lockfile')
  await writeFile(
    path.join(tools, 'npm'),
    `#!/bin/sh
case " $* " in *" -g "*) echo "npm error code EACCES" >&2; exit 243;; esac
ln -s '${lockfile}' node_modules/@vzn/vx-lockfile
echo '{"name":"app","lockfileVersion":3,"packages":{"":{"name":"app"}}}' > package-lock.json
`,
  )
  chmodSync(path.join(tools, 'npm'), 0o755)
  const p = Bun.spawn({
    cmd: [process.execPath, '--define', 'VX_RELEASE="1.2.3"', BIN, 'init'],
    cwd: dir,
    env: {
      ...process.env,
      PATH: `${tools}:/usr/bin:/bin`,
      NO_COLOR: '1',
      CI: '',
      GITHUB_ACTIONS: '',
      VX_HANDED_OFF: '1',
      npm_config_user_agent: 'npm/10.9.0 node/v22.0.0 linux x64',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ])
  return { code: await p.exited, out, err }
}

it("goes on with the project's own vx, and starts that one", async () => {
  const r = await init(true)
  expect([r.code, r.err]).toEqual([0, 'npm error code EACCES\n'])
  expect(r.out).toContain(
    "no global vx: npm install -g @vzn/vx@1.2.3 failed (exit 243); the project's own runs",
  )
  expect(r.out).toMatch(/then npx @vzn\/vx lock && npx @vzn\/vx run <task>/)
  expect(r.out).not.toMatch(/installed +npm install -g/)
}, 30_000)

it('with no package.json there is no other vx: init stops', async () => {
  const r = await init(false)
  expect(r.code).toBe(1)
  expect(r.err).toContain('npm install -g @vzn/vx@1.2.3 failed (exit 243)')
}, 30_000)
