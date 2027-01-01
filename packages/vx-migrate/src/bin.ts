#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null
// `bunx @vzn/vx-migrate` — the adoption tool's own entry. Core's error
// classes are honoured the way `vx` honours them: a UserError is one line
// on stderr, anything else is a crash worth a stack.
//
// Only what every core release exports is imported before the release check:
// `bun x` keeps the @vzn/vx already in its install directory beside a newer
// vx-migrate (a peer range it does not enforce), and a static import of the
// mapper crashed on a missing export there (Growth).

import path from 'node:path'
import * as core from '@vzn/vx'
import { isUserError, UserError, VERSION } from '@vzn/vx'
import { ownVersion } from './adopt.js'

// A reader that leaves is no failure: `vx-migrate --dry | head -1` ended in a
// stack. As `vx` does (its src/bin.ts); any other refusal still throws.
for (const stream of [process.stdout, process.stderr])
  stream.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EPIPE') throw err
  })

try {
  const own = ownVersion()
  if (own !== null && VERSION !== '0.0.0' && VERSION !== own) {
    const core = Bun.resolveSync('@vzn/vx', import.meta.dir)
    const at = core.lastIndexOf(`${path.sep}node_modules${path.sep}`)
    const modules = at === -1 ? path.dirname(core) : core.slice(0, at + '/node_modules'.length)
    throw new UserError(
      `vx-migrate ${own} loaded @vzn/vx ${VERSION} from ${modules}; every @vzn package releases together — install @vzn/vx@${own} there, or delete that node_modules and run it again`,
    )
  }
  const { migrateCmd } = await import('./migrate.js')
  process.exitCode = await migrateCmd(process.argv.slice(2))
} catch (thrown) {
  // A full disk or a read-only folder; by namespace, as `ui` is below.
  const err = (core as Partial<typeof core>).fsRefusal?.(thrown) ?? thrown
  // `ui` by namespace: a core older than it has none, and its refusal
  // still reaches the reader.
  const ui = (core as Partial<typeof core>).ui
  // Asked for JSON (`vx init --dry --format json` hands a Turbo or Nx repo
  // here), a refusal is core's error document on stdout too
  // (schemas/error.json): stdout was empty.
  const args = process.argv.slice(2)
  if (args.some((a, i) => a === '--format=json' || (a === '--format' && args[i + 1] === 'json'))) {
    const message = err instanceof Error ? err.message : String(err)
    const own = isUserError(err) ? (err as { code?: unknown }).code : 'VX_E_INTERNAL'
    const code = typeof own === 'string' ? own : 'VX_E_REFUSED'
    const docs = code.startsWith('VX_E_')
      ? { docs: `https://vznjs.github.io/vx/cli/#${code.toLowerCase()}` }
      : {}
    const doc = `${JSON.stringify({ ok: false, error: { code, message: `vx-migrate: ${message}`, ...docs } })}\n`
    if (ui === undefined) process.stdout.write(doc)
    else ui.data('out', doc)
  }
  if (isUserError(err)) {
    if (ui === undefined) process.stderr.write(`vx-migrate: ${err.message}\n`)
    else ui.say('error', `vx-migrate: ${err.message}`)
    process.exitCode = 1
  } else {
    throw err
  }
}
