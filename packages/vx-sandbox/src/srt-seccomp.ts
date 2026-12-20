// SRT's seccomp helper binaries, where SRT vendors them.

import type { EmbeddedBinary } from '@vzn/vx'

export const SECCOMP: EmbeddedBinary = {
  x64: Bun.resolveSync(
    '@anthropic-ai/sandbox-runtime/vendor/seccomp/x64/apply-seccomp',
    import.meta.dir,
  ),
  arm64: Bun.resolveSync(
    '@anthropic-ai/sandbox-runtime/vendor/seccomp/arm64/apply-seccomp',
    import.meta.dir,
  ),
}
