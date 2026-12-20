// `sandbox()`: the vx sandbox as a plugin. Core keeps each task's
// `exec.sandbox` config and calls this runtime for every sandboxed task;
// with none declared, `vx lock` refuses exec.sandbox. The package's bin,
// `@vzn/vx-sandbox install`, readies a machine for it (M 2026-12-20).

import { definePlugin, type SandboxRuntime, type VxPlugin } from '@vzn/vx'
import { keyedOutsideGrants } from './binds.js'
import { nestedWritesHint, othersOutputsHint, rootFileWriteHint, sandboxFix } from './fix.js'
import { inputFolders, outputsOutsideWrites } from './grants.js'
import {
  dependencyReads,
  prepareSandbox,
  reachedWithheld,
  sandboxRequestFor,
  standAtRoot,
  sweepPlaceholders,
  tmpUnderDev,
  untouchedPlaceholderLine,
  withheldLinkLine,
} from './request.js'
import { runSandboxed } from './runtime.js'
import { networkPatternRefusal, probeSandbox, resetSandbox, SANDBOX_SET_ENV } from './session.js'
import { untracedReason } from './trace.js'

const runtime: SandboxRuntime = {
  setEnv: SANDBOX_SET_ENV,
  networkPatternRefusal,
  probeSandbox,
  resetSandbox,
  untracedReason,
  tmpUnderDev,
  prepareSandbox,
  standAtRoot,
  sandboxRequestFor,
  dependencyReads,
  runSandboxed,
  sweepPlaceholders,
  untouchedPlaceholderLine,
  reachedWithheld,
  withheldLinkLine,
  keyedOutsideGrants,
  inputFolders,
  outputsOutsideWrites,
  sandboxFix,
  nestedWritesHint,
  othersOutputsHint,
  rootFileWriteHint,
}

/** The vx sandbox: runs every task's `exec.sandbox` (bubblewrap on Linux, Seatbelt on macOS). */
export function sandbox(): VxPlugin {
  return definePlugin(import.meta, {
    sandbox: runtime,
  })
}
