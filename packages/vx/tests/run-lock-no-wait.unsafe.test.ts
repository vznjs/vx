// Two waits of the run lock that had no end: for a holder that is not there,
// on a disk that refuses every lock, and for the run whose own task started
// this vx with none of its variables. Unsafe: strace, and a pid namespace of
// its own.
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { addProject, makeWorkspace } from './helpers/workspace.js'

const CORE = path.resolve(import.meta.dir, '..')
const BIN = path.join(CORE, 'src', 'bin.ts')
/** A run that waits for a holder says so after a second and never ends. */
const LIMIT_MS = 10_000

async function outputOf(cmd: string[], cwd: string): Promise<{ code: number; text: string }> {
  const child = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe', timeout: LIMIT_MS })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { code, text: out + err }
}

describe('the run lock waits for no one who cannot let it go', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'vx-run-lock-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it.skipIf(Bun.which('strace') === null)(
    'a disk that refuses every lock has no holder: the run goes on',
    async () => {
      const script = path.join(dir, 'take.ts')
      await Bun.write(
        script,
        `const { acquireRunLock } = await import(${JSON.stringify(path.join(CORE, 'src/orchestrator/run-lock.ts'))})
const dir = ${JSON.stringify(dir)}
const release = await acquireRunLock(dir, { dir, log: (line) => console.log(line) })
console.log('took it')
await release()
`,
      )
      const refused = ['-e', 'trace=fcntl', '-e', 'inject=fcntl:error=ENOLCK']
      const { code, text } = await outputOf(
        ['strace', '-f', '-o', '/dev/null', ...refused, process.execPath, script],
        dir,
      )
      expect(text).toBe('took it\n')
      expect(code).toBe(0)
    },
    LIMIT_MS + 5_000,
  )

  it.each([
    ['the same temp folder', 'os.tmpdir'],
    ['another temp folder', 'own'],
  ])(
    'a task that clears its variables and calls vx is refused, in %s',
    async (_, tmp) => {
      const root = await makeWorkspace({ dir })
      const env = `env -i PATH="$PATH" HOME="$HOME" TMPDIR=${tmp === 'own' ? dir : os.tmpdir()}`
      const inner = `${env} ${process.execPath} ${BIN} run build --all`
      await addProject(
        root,
        'app',
        `export default { tasks: {
          build: { exec: { command: 'echo built' } },
          check: { exec: { command: ${JSON.stringify(inner)} } },
        } }`,
      )
      expect((await outputOf([process.execPath, BIN, 'lock'], root)).code).toBe(0)
      const { code, text } = await outputOf([process.execPath, BIN, 'run', 'app#check'], root)
      expect(text).toContain('this vx runs inside a task of a vx run on this workspace')
      expect(code).toBe(1)
    },
    LIMIT_MS + 5_000,
  )
})
