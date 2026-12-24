// Module contract. Cross-module imports must come through here
// (tests/module-boundaries.test.ts). Core holds a sandboxed task's config,
// what it reasons from that config alone (paths, write reach) and the seam
// a sandbox plugin fills (`seam.ts`); the plugin runs the sandbox.

export {
  dependencyReads,
  inputFolders,
  keyedOutsideGrants,
  nestedWritesHint,
  othersOutputsHint,
  outputsOutsideWrites,
  prepareSandbox,
  probeSandbox,
  reachedWithheld,
  resetSandbox,
  rootFileWriteHint,
  runSandboxed,
  SANDBOX_SET_ENV,
  sandboxConfigRefusal,
  sandboxFix,
  sandboxRequestFor,
  setSandboxRuntime,
  standAtRoot,
  tmpUnderDev,
  untracedReason,
  withheldLinkLine,
} from './seam.js'
export { atOrUnder, sandboxReads, toRealPath, unmountable, wildcardAt } from './paths.js'
export {
  commandWriteReach,
  grantedWriteGlobs,
  mayWriteFingerprint,
  undeclaredWriteReach,
  type WriteReach,
} from './reach.js'
export type {
  DependencyReads,
  OutputOwner,
  ReadableDep,
  SandboxArmer,
  SandboxAvailability,
  SandboxedNode,
  SandboxedRunArgs,
  SandboxedRunResult,
  SandboxRequest,
  SandboxRuntime,
  WithheldLink,
} from './types.js'
import * as sandboxHost from './host.js'
export { sandboxHost }
export {
  type MadeFolder,
  namedOutputFolders,
  namedTaskOutputs,
  sweepMadeFolders,
} from './made-folders.js'
