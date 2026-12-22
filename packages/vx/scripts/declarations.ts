// The type files a release publishes. The packages ship TypeScript source,
// so a user's own type check walked all of it under THEIR options, with or
// without `@types/bun`: a workspace.ts naming two plugins gave hundreds of
// errors from inside node_modules, which `skipLibCheck` skips only in `.d.ts`.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const PACKAGES = path.resolve(import.meta.dir, '../..')
/** Where each published package holds its type files. */
export const TYPES = 'types'

/** `./src/a/b.ts` as the published `./types/a/b.d.ts`. */
export function declarationOf(source: string): string {
  return source.replace(/^\.\/src\/(.+)\.ts$/, `./${TYPES}/$1.d.ts`)
}

/** An exports map with every `types` target under `src/` at its type file. */
export function typedExports(exports: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(exports).map(([name, target]) => [
      name,
      target !== null && typeof target === 'object' && 'types' in target
        ? { ...target, types: declarationOf(String(target.types)) }
        : target,
    ]),
  )
}

/** Each entry of an exports map (`./config`) with its `types` target. */
function entries(exports: Record<string, unknown>): Array<[name: string, types: string]> {
  return Object.entries(exports).flatMap(([name, target]) =>
    target !== null && typeof target === 'object' && 'types' in target
      ? [[name, String(target.types)] as [string, string]]
      : [],
  )
}

/** Every published entry's type files by path (`vx/src/index.d.ts`), from one tsc run. */
let emitted: Map<string, string> | undefined
function declarations(): Map<string, string> {
  if (emitted !== undefined) return emitted
  const dir = mkdtempSync(path.join(tmpdir(), 'vx-types-'))
  try {
    const files: string[] = []
    // By source, not through node_modules: tsc writes no type file for what it
    // met there first, and which path it meets first changed from run to run.
    const paths: Record<string, string[]> = {}
    for (const manifest of new Bun.Glob('*/package.json').scanSync(PACKAGES)) {
      const pkg = JSON.parse(readFileSync(path.join(PACKAGES, manifest), 'utf8')) as {
        name: string
        private?: boolean
        exports?: Record<string, unknown>
      }
      if (pkg.private === true) continue
      for (const [name, source] of entries(pkg.exports ?? {})) {
        if (!source.startsWith('./src/')) continue
        const file = path.join(PACKAGES, path.dirname(manifest), source)
        files.push(file)
        paths[path.posix.join(pkg.name, name)] = [file]
      }
    }
    writeFileSync(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({
        extends: path.join(PACKAGES, 'vx/tsconfig.json'),
        compilerOptions: {
          noEmit: false,
          declaration: true,
          emitDeclarationOnly: true,
          paths,
          rootDir: PACKAGES,
          outDir: path.join(dir, 'out'),
          typeRoots: [path.resolve(PACKAGES, '../node_modules/@types')],
        },
        files,
        include: [],
      }),
    )
    const tsc = path.join(
      path.dirname(Bun.resolveSync('typescript/package.json', import.meta.dir)),
      'bin/tsc',
    )
    const ran = Bun.spawnSync({
      cmd: [process.execPath, tsc, '-p', dir],
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (ran.exitCode !== 0)
      throw new Error(`no type files: ${ran.stdout.toString()}${ran.stderr.toString()}`)
    const out = path.join(dir, 'out')
    emitted = new Map(
      [...new Bun.Glob('**/*.d.ts').scanSync(out)].map((f) => [
        f,
        readFileSync(path.join(out, f), 'utf8'),
      ]),
    )
    return emitted
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Write the type files of `exports` (a package's shipped ones, as its source
 * manifest has them) under `<into>/types`: the entries' and those they name.
 */
export function emitDeclarations(args: {
  /** The package's folder name under packages/. */
  pkg: string
  exports: Record<string, unknown>
  into: string
}): void {
  const queue = entries(args.exports).map(([, f]) => path.relative(TYPES, declarationOf(f)))
  const seen = new Set(queue)
  for (const file of queue) {
    const text = declarations().get(path.join(args.pkg, 'src', file))
    if (text === undefined) throw new Error(`packages/${args.pkg} has no type file ${file}`)
    const to = path.join(args.into, TYPES, file)
    mkdirSync(path.dirname(to), { recursive: true })
    writeFileSync(to, text)
    for (const [, named] of text.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)\.js["']/g)) {
      const next = path.join(path.dirname(file), `${named}.d.ts`)
      if (!seen.has(next)) queue.push(next)
      seen.add(next)
    }
  }
}
