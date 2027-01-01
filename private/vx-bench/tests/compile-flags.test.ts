import { expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { baseCompileFlags, vxCompileFlags } from '../compile-entries.js'

it("times vx compiled with the release's flags", () => {
  // The bench's own copy lacked this one: its vx loaded `.env` at start.
  expect(vxCompileFlags()).toContain('--no-compile-autoload-dotenv')
  expect(vxCompileFlags()).toContain('--aot')
  for (const file of ['compare.ts', 'pr-bench.ts', 'real/nightly.ts']) {
    const src = readFileSync(path.join(import.meta.dir, '..', file), 'utf8')
    expect(src).toMatch(/'--compile',\s*\.\.\.vxCompileFlags\(\),/)
  }
})

it('compiles a base with the flags its own release used', () => {
  const pkg = mkdtempSync(path.join(os.tmpdir(), 'vx-base-flags-'))
  try {
    writeFileSync(
      path.join(pkg, 'vx.config.ts'),
      'command: `bun build --compile --minify --bytecode --target=bun-${target}`',
    )
    expect(baseCompileFlags(pkg)).toEqual(['--minify', '--bytecode'])
    mkdirSync(path.join(pkg, 'scripts'))
    writeFileSync(
      path.join(pkg, 'scripts', 'compile-flags.ts'),
      "export const compileFlags = () => ['--aot']\n",
    )
    expect(baseCompileFlags(pkg)).toEqual(['--aot'])
  } finally {
    rmSync(pkg, { recursive: true, force: true })
  }
})
