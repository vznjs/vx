// The types of install.mjs, plain JavaScript so Node runs it from node_modules.

/** A refusal the bin prints as one line: no stack. */
export declare class InstallError extends Error {
  readonly code: string
  constructor(message: string, code?: string)
}

/** A command's exit code; it writes to this process's stdout and stderr. */
export type Shell = (argv: readonly string[]) => Promise<number>

/** Why the runtime cannot start a task here, or undefined where it can. */
export type Prove = (sh: Shell) => Promise<string | undefined>

export interface SetupOptions {
  /** Where fetched packages are kept, for a CI cache to save and restore. */
  readonly debs: string
  readonly platform?: NodeJS.Platform
  readonly root?: boolean
  readonly sh?: Shell
  readonly has?: (bin: string) => boolean
  readonly print?: (line: string) => void
  /** Whether this runs in a container, where a sandbox that cannot start is said, not failed. */
  readonly container?: () => boolean
  readonly prove?: Prove
  /** Whether the kernel lets a program make user namespaces only under an AppArmor profile. */
  readonly restricted?: () => boolean
  /** Waits before another try, while something else holds apt's lists. */
  readonly sleep?: (ms: number) => Promise<unknown>
}

export declare function setup(o: SetupOptions): Promise<number>
export declare function runInstall(argv: readonly string[]): Promise<number>
