// TMP and TEMP pass through from the host (ESSENTIAL_ENV), but only TMPDIR
// was pointed at the task's own temp directory: inside the sandbox the
// other two named a host directory mounted read-only, and a tool that
// reads them (`mktemp -p "$TMP"`, a script's `${TEMP:-/tmp}`) failed with
// "Read-only file system" (probed 2026-10-08).
import { mkdirSync, realpathSync, symlinkSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { run } from './helpers/orchestrator.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const available = await sandboxAvailable('sandbox temp vars test')
const BIN = path.join(import.meta.dir, '..', 'src', 'bin.ts')
const quiet = { status() {}, taskStdout() {}, taskStderr() {}, taskComplete() {} }

describe.skipIf(!available || process.platform !== 'linux')('a sandboxed task', () => {
  let root: string
  const saved = { TMP: process.env['TMP'], TEMP: process.env['TEMP'] }
  beforeEach(async () => {
    root = realpathSync(await makeWorkspace({ prefix: 'vx-temp-vars-' }))
    // A host temp directory outside the project: read-only in the sandbox.
    const host = path.join(root, 'host-tmp')
    mkdirSync(host)
    process.env['TMP'] = host
    process.env['TEMP'] = host
  })
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await rm(root, { recursive: true, force: true })
  })

  it('can write where TMPDIR, TMP and TEMP point, and they agree', async () => {
    const dir = await addProject(root, 'app', {
      config: `export default { tasks: { t: { exec: {
        command: 'for v in TMPDIR TMP TEMP; do eval d=\\\\$$v; touch "$d/w" && echo "$v ok" || echo "$v refused"; done > out.txt; [ "$TMP" = "$TMPDIR" ] && [ "$TEMP" = "$TMPDIR" ] && echo same >> out.txt; true',
        sandbox: { allow: { write: ['out.txt'] } },
      } } } }\n`,
    })
    const r = await run({ cwd: root, tasks: ['t'], log: quiet })
    expect(r.outcomes[0]?.status).toBe('success')
    expect(await readFile(path.join(dir, 'out.txt'), 'utf8')).toBe(
      'TMPDIR ok\nTMP ok\nTEMP ok\nsame\n',
    )
  })

  it('CONTROL: unsandboxed, TMP and TEMP keep the host value', async () => {
    const dir = await addProject(root, 'app', {
      config: `export default { tasks: { t: { exec: {
        command: 'echo "$TMP $TEMP" > out.txt',
      } } } }\n`,
    })
    const r = await run({ cwd: root, tasks: ['t'], log: quiet })
    expect(r.outcomes[0]?.status).toBe('success')
    const host = path.join(root, 'host-tmp')
    expect(await readFile(path.join(dir, 'out.txt'), 'utf8')).toBe(`${host} ${host}\n`)
  })
})

describe.skipIf(!available || process.platform !== 'linux')('the machine around a sandbox', () => {
  let root: string
  beforeEach(async () => {
    root = realpathSync(await makeWorkspace({ prefix: 'vx-temp-vars-' }))
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  async function vx(env: Record<string, string>, exec: object): Promise<string> {
    await addProject(root, 'app', {
      config: `export default { tasks: { t: { exec: ${JSON.stringify(exec)} } } }\n`,
    })
    const at = {
      cwd: root,
      env: { ...process.env, ...env },
      stdout: 'pipe',
      stderr: 'pipe',
    } as const
    expect(await Bun.spawn([process.execPath, BIN, 'lock'], at).exited).toBe(0)
    const p = Bun.spawn([process.execPath, BIN, 'run', 'app#t'], at)
    const [out, err] = await Promise.all([p.stdout.text(), p.stderr.text()])
    return out + err
  }

  // Any answer line will do: the proxy's sockets lie in the temp folder.
  const ASK = `exec 5<>/dev/tcp/127.0.0.1/3128; printf 'GET / HTTP/1.1\\r\\n\\r\\n' >&5; read -r a <&5; echo "answer <$a>"`
  it.each(['in the workspace', 'behind a link'])(
    'reaches its granted hosts with the temp folder %s',
    async (where) => {
      const outside = realpathSync(await mkdtemp(path.join(tmpdir(), 'vx-tmp-')))
      let TMPDIR = path.join(root, '.tmp')
      mkdirSync(TMPDIR)
      if (where === 'behind a link') {
        TMPDIR = path.join(outside, 'l')
        mkdirSync(path.join(outside, 'real'))
        symlinkSync(path.join(outside, 'real'), TMPDIR)
      }
      try {
        const said = await vx(
          { TMPDIR },
          {
            command: `bash -c '${ASK.replaceAll("'", `'"'"'`)}'`,
            sandbox: { allow: { network: ['a.example'] } },
          },
        )
        expect(said).toContain('answer <HTTP/1.1 ')
      } finally {
        await rm(outside, { recursive: true, force: true })
      }
    },
  )

  it('prints no locale warning for an LC_ALL the machine lacks, and keeps it', async () => {
    const said = await vx({ LC_ALL: 'xx_XX.UTF-8' }, { command: 'echo "is $LC_ALL"', sandbox: {} })
    expect(said).toContain('is xx_XX.UTF-8')
    expect(said).not.toContain('setlocale')
  })
})
