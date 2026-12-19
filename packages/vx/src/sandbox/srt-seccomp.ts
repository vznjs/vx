// oxlint-disable-next-line typescript/triple-slash-reference
/// <reference path="./vendor-files.d.ts" />
// SRT's seccomp helper binaries, apart from seccomp-helper.ts: the runtime
// is an optional peer, and this module's static imports fail to load
// without it, so only `applySeccompPath` (a sandboxed run) imports it.

import arm64 from '@anthropic-ai/sandbox-runtime/vendor/seccomp/arm64/apply-seccomp' with { type: 'file' }
import x64 from '@anthropic-ai/sandbox-runtime/vendor/seccomp/x64/apply-seccomp' with { type: 'file' }
import type { EmbeddedBinary } from '../util/index.js'

export const SECCOMP: EmbeddedBinary = { x64, arm64 }
