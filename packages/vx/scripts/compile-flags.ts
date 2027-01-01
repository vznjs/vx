// What `bun build --compile` takes for a vx binary, one list for the release
// (`compile.bun.*` in vx.config.ts), check-binary.ts, the tests that build a
// binary and the benches, so each holds the binary users install.

export type CompileTarget = 'linux-x64' | 'linux-arm64' | 'darwin-x64' | 'darwin-arm64'

/** This machine's target. */
export const HOST_TARGET =
  `${process.platform === 'darwin' ? 'darwin' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'x64'}` as CompileTarget

/**
 * Compiled to machine code ahead of time (`--aot`): no JIT, no warm-up, and
 * a run with nothing to do takes 36-45 % less time on Linux. Configs and
 * plugins load from disk. Bun compiles so only for the platform it runs on.
 */
const AOT = ['--aot', '--aot-allow-code-from-disk']

/**
 * No CI worker is an Intel Mac, so its binary is cross-compiled, with the
 * JIT at Bun's defaults: untuned, 600 projects took 3 to 25 % less time than
 * the tuned Bun 1.4.5 binary, for up to 12 % more CPU on a run with little to
 * do (2027-01-01, Linux). The define: compiled with --no-compile-autoload-dotenv, this kind
 * writes "development" over the text `process.env.NODE_ENV` of every file it
 * imports while the variable is unset.
 */
const JIT = ['--bytecode', '--compile-exec-argv=--define=process.env.NODE_ENV:process.env.NODE_ENV']

export function compileFlags(target: CompileTarget = HOST_TARGET): string[] {
  return [
    ...(target === 'darwin-x64' ? JIT : AOT),
    '--no-compile-autoload-dotenv',
    '--no-compile-autoload-bunfig',
    '--compile-autoload-package-json',
    '--compile-autoload-tsconfig',
    '--minify',
    '--format=esm',
    '--splitting',
  ]
}
