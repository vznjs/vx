// `vx lock` writes each config as evaluated into .vx/projects.lock, which is
// committed. A config that interpolated a secret from the environment
// (`--token ${process.env.API_TOKEN}`) wrote the value there, and
// masking it would freeze a `***` that every run then runs. The lock is
// refused instead, naming where the value sits (L-42).
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'bun:test'
import { localWorkspaceSource } from './helpers/local-workspace.js'
import { pluginSource } from './helpers/plugin.js'
import { BIN } from './helpers/vx.js'
import { gitIn } from './helpers/workspace.js'

const SECRET = 'supersecretvalue123'
const roots: string[] = []

afterAll(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true })
})

async function lock(
  config: string,
  env: Record<string, string>,
  files: Record<string, string> = {},
  args: string[] = [],
  at?: string,
  plugins: string[] = [],
) {
  const root = at ?? (await mkdtemp(path.join(os.tmpdir(), 'vx-lock-secret-')))
  if (at === undefined) roots.push(root)
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'r', private: true, workspaces: ['packages/*'] }),
  )
  await Bun.write(path.join(root, '.vx/workspace.mjs'), localWorkspaceSource(plugins))
  const dir = path.join(root, 'packages', 'a')
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'a' }))
  await writeFile(path.join(dir, 'vx.config.mjs'), config)
  for (const [name, text] of Object.entries(files)) await Bun.write(path.join(root, name), text)
  const r = Bun.spawnSync({
    cmd: [process.execPath, BIN, 'lock', ...args],
    cwd: root,
    env: { ...process.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return {
    root,
    code: r.exitCode,
    err: r.stderr.toString(),
    written: existsSync(path.join(root, '.vx/projects.lock')),
  }
}

const bare = (r: Awaited<ReturnType<typeof lock>>) => ({
  code: r.code,
  err: r.err,
  written: r.written,
})

const INTERPOLATED = `export default { tasks: {
  deploy: { exec: {
    command: \`deploy --token \${process.env.API_TOKEN}\`,
    env: { define: { NPM_AUTH: process.env.GH_PAT ?? '' }, secret: ['GH_PAT'] },
  } },
} }
`

describe('vx lock and a secret in an evaluated config', () => {
  it('refuses, names each place, and writes nothing', async () => {
    const r = await lock(INTERPOLATED, { API_TOKEN: SECRET, GH_PAT: 'ghp_patvalue456' })
    expect(bare(r)).toEqual({
      code: 1,
      err:
        '✗ vx lock  lock not written\n\n' +
        '  these configs evaluated to a secret value\n' +
        '  a: tasks.deploy.exec.command holds $API_TOKEN\n' +
        '  a: tasks.deploy.exec.env.define.NPM_AUTH holds $GH_PAT\n' +
        '  the lock is committed, so the secret would be too\n\n' +
        '  fix  let the shell expand it ($API_TOKEN in the command, the name in exec.env.passThrough) instead of reading process.env in the config\n',
      written: false,
    })
  })

  it('the hint names the variable that leaked, not a fixed one', async () => {
    const r = await lock(INTERPOLATED, { API_TOKEN: '', GH_PAT: 'ghp_patvalue456' })
    expect(r.err).toBe(
      '✗ vx lock  lock not written\n\n' +
        '  these configs evaluated to a secret value\n' +
        '  a: tasks.deploy.exec.env.define.NPM_AUTH holds $GH_PAT\n' +
        '  the lock is committed, so the secret would be too\n\n' +
        '  fix  let the shell expand it ($GH_PAT in the command, the name in exec.env.passThrough) instead of reading process.env in the config\n',
    )
  })

  it('locks the same config when the environment holds no secret (control)', async () => {
    const r = await lock(INTERPOLATED, { API_TOKEN: '', GH_PAT: '' })
    expect(bare(r)).toEqual({ code: 0, err: '', written: true })
  })

  // The refusal asked to stop reading process.env of configs that never did:
  // the value came from a preset package or a committed file.
  it('locks a value a committed file spells; one only a review copy or the working copy holds is refused', async () => {
    const reading = (file: string) =>
      `import { readFileSync } from 'node:fs'
const v = readFileSync(new URL('../../${file}', import.meta.url), 'utf8').trim()
export default { tasks: { up: { exec: { command: 'up', env: { define: { AUTH_SECRET: v } } } } } }
`
    const r = await lock(reading('dev.txt'), { AUTH_SECRET: '' }, { 'dev.txt': `${SECRET}\n` })
    const git = gitIn(r.root)
    git('init', '-q')
    git('add', 'dev.txt')
    // Staged is not published: a token pasted into a tracked file to debug.
    const staged = await lock(reading('dev.txt'), { AUTH_SECRET: SECRET }, {}, [], r.root)
    expect(staged.err).toContain('a: tasks.up.exec.env.define.AUTH_SECRET holds $AUTH_SECRET')
    git('commit', '-q', '-m', 'dev')
    expect((await lock(reading('dev.txt'), { AUTH_SECRET: SECRET }, {}, [], r.root)).err).toBe('')
    // The lock and the review copy now hold it, and vouch for nothing.
    git('add', '-A')
    git('mv', 'dev.txt', '.env')
    git('rm', '-q', '--cached', '.env')
    git('commit', '-q', '-m', 'locked')
    const only = await lock(reading('.env'), { AUTH_SECRET: SECRET }, {}, [], r.root)
    expect(only.err).toContain('a: tasks.up.exec.env.define.AUTH_SECRET holds $AUTH_SECRET')
  })

  // The output masks a URL's password and each line of a PEM key: the lock
  // looked for the whole value only, and wrote either piece.
  it('refuses a piece of a value the output masks: a URL password, a key line', async () => {
    const r = await lock(
      `export default { tasks: { up: { exec: {
  command: 'up --pw ' + new URL(process.env.DATABASE_URL).password + ' --key ' + process.env.SIGNING_KEY.split('\\n')[1],
} } } }
`,
      {
        DATABASE_URL: 'postgres://app:dbpass-value@db/app',
        SIGNING_KEY: '-----BEGIN KEY-----\nkeyline-value-two\n-----END KEY-----',
      },
    )
    expect([r.code, r.written]).toEqual([1, false])
    expect(r.err).toContain('a: tasks.up.exec.command holds $DATABASE_URL\n')
    expect(r.err).toContain('a: tasks.up.exec.command holds $SIGNING_KEY\n')
  })

  // The output masks a secret-named define's value whatever variable it was
  // read from; the lock asked only process.env's own names, and wrote it.
  it("refuses a secret-named define's value read from a variable of any name", async () => {
    const r = await lock(
      `export default { tasks: { up: { exec: {
  command: 'up',
  env: { define: { API_TOKEN: process.env.MY_CREDS, SECRET_KEY: process.env.API_KEY, NODE_AUTH_TOKEN: '\${NPM_TOKEN}' } },
} } } }
`,
      { MY_CREDS: 'creds-value-789', API_KEY: 'apikey-value-456' },
    )
    expect([r.code, r.written]).toEqual([1, false])
    // Each place once, though API_KEY is a secret by its own name too.
    expect(r.err.split('\n').filter((l) => l.includes(' holds '))).toEqual([
      '  a: tasks.up.exec.env.define.API_TOKEN holds $MY_CREDS',
      '  a: tasks.up.exec.env.define.SECRET_KEY holds $API_KEY',
    ])
  })

  // A literal define is the config's own text, committed already; npm's
  // `\${NPM_TOKEN}` spelling is no secret at all.
  it('locks a secret-named define written in the config (control)', async () => {
    const r = await lock(
      `export default { tasks: { up: { exec: { command: 'up', env: { define: { NODE_AUTH_TOKEN: '\${NPM_TOKEN}' } } } } } }\n`,
      { MY_CREDS: 'creds-value-789' },
    )
    expect(bare(r)).toEqual({ code: 0, err: '', written: true })
  })

  it('locks a command the shell expands (control)', async () => {
    const r = await lock(
      `export default { tasks: { deploy: { exec: { command: 'deploy --token $API_TOKEN', env: { passThrough: ['API_TOKEN'] } } } } }\n`,
      { API_TOKEN: SECRET },
    )
    expect(bare(r)).toEqual({ code: 0, err: '', written: true })
  })

  // The everyday dev database: the URL's password is `postgres`, and a
  // config that names the service in its own text evaluated no secret.
  it('locks a value the config spells itself, a URL password among them', async () => {
    const r = await lock(
      `export default { tasks: { 'db:up': { exec: { command: 'docker compose up -d postgres' } } } }\n`,
      {
        DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/app',
        POSTGRES_PASSWORD: 'postgres',
      },
    )
    expect(bare(r)).toEqual({ code: 0, err: '', written: true })
  })

  it('still refuses that value read from the environment', async () => {
    const r = await lock(
      `export default { tasks: { psql: { exec: { command: 'psql ' + process.env.DATABASE_URL } } } }\n`,
      { DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/app' },
    )
    expect([r.code, r.written]).toEqual([1, false])
    expect(r.err).toContain('a: tasks.psql.exec.command holds $DATABASE_URL\n')
  })

  // A `project` plugin's command is the text of the file it read (a
  // package.json script turbo() maps): CI's service database refused
  // `vx lock --check` there, though the lock spelled no value of its own.
  it('locks a value a file the project stage read spells', async () => {
    const MAPPER = pluginSource(
      'org/scripts',
      `{ project(config, ctx) {
          const at = require('node:path').join(ctx.dir, 'scripts.json')
          ctx.read(at)
          config.tasks = { db: { exec: { command: JSON.parse(require('node:fs').readFileSync(at, 'utf8')).db } } }
        } }`,
    )
    const files = { 'packages/a/scripts.json': '{"db":"docker compose up -d postgres"}\n' }
    const db = { DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/app' }
    const r = await lock('export default {}\n', db, files, [], undefined, [MAPPER])
    expect(bare(r)).toEqual({ code: 0, err: '', written: true })
    const check = await lock('export default {}\n', db, files, ['--check'], r.root, [MAPPER])
    expect([check.code, check.err]).toEqual([0, ''])
  })

  // The text that counts is each module the config evaluates: a preset
  // that reads the environment is caught though the config never spells it.
  it('refuses a secret an imported preset reads, and locks one it spells', async () => {
    const files = {
      'shared/env.mjs': `export const deploy = { exec: { command: 'deploy --token ' + process.env.API_TOKEN } }\n`,
      'shared/spelled.mjs': `export const up = { exec: { command: 'up --as ${SECRET}' } }\n`,
    }
    const r = await lock(
      `import { deploy } from '../../shared/env.mjs'\nexport default { tasks: { deploy } }\n`,
      { API_TOKEN: SECRET },
      files,
    )
    expect([r.code, r.written]).toEqual([1, false])
    expect(r.err).toContain('a: tasks.deploy.exec.command holds $API_TOKEN\n')
    const ok = await lock(
      `import { up } from '../../shared/spelled.mjs'\nexport default { tasks: { up } }\n`,
      { API_TOKEN: SECRET },
      files,
    )
    expect(bare(ok)).toEqual({ code: 0, err: '', written: true })
  })

  // `--check` audits what `vx lock` would write here: it passed a lock
  // holding a value that is a secret in this environment.
  it('--check agrees with vx lock about a secret value', async () => {
    const config = `export default { tasks: { up: { exec: { command: 'up --as ' + process.env.WHO } } } }\n`
    const first = await lock(config, { WHO: SECRET })
    expect(bare(first)).toEqual({ code: 0, err: '', written: true })
    const env = { WHO: SECRET, API_TOKEN: SECRET }
    const relock = await lock(config, env, {}, [], first.root)
    expect([relock.code, relock.err]).toEqual([
      1,
      expect.stringContaining('a: tasks.up.exec.command holds $API_TOKEN\n'),
    ])
    const check = await lock(config, env, {}, ['--check'], first.root)
    expect([check.code, check.err]).toEqual([
      1,
      expect.stringContaining('a: tasks.up.exec.command holds $API_TOKEN'),
    ])
    const literal = `export default { tasks: { 'db:up': { exec: { command: 'docker compose up -d postgres' } } } }\n`
    const db = { DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/app' }
    const locked = await lock(literal, db)
    expect(locked.code).toBe(0)
    const checked = await lock(literal, db, {}, ['--check'], locked.root)
    expect([checked.code, checked.err]).toEqual([0, ''])
  })
})
