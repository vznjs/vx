#!/usr/bin/env node
// `@vzn/vx-sandbox install`: the package's own bin (M 2026-12-20, as
// `playwright install` is Playwright's). Plain JavaScript on Node's API, so
// `npx`, `pnpm dlx`, `yarn dlx` or `bunx` runs it where neither vx nor Bun
// is installed: a dev machine, a CI job, a Dockerfile. A refusal is one
// line on stderr, anything else a crash worth a stack.

import { InstallError, runInstall } from './install.mjs'

try {
  process.exitCode = await runInstall(process.argv.slice(2))
} catch (err) {
  if (!(err instanceof InstallError)) throw err
  process.stderr.write(`@vzn/vx-sandbox install: ${err.message}\n`)
  process.exitCode = 1
}
