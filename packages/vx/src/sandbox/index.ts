// Module contract. Cross-module imports must come through here
// (tests/module-boundaries.test.ts). The sandbox takes a task's request
// and returns its result plus the violations it saw; what it exports is
// only what the orchestrator and the façade call.

export {
  networkPatternRefusal,
  probeSandbox,
  releaseBridges,
  resetSandbox,
  SANDBOX_SET_ENV,
} from './session.js'
export { runSandboxed, wrapSandboxedCommand } from './runtime.js'
export { untracedReason } from './trace.js'
export { atOrUnder, sandboxReads, toRealPath, unmountable, wildcardAt } from './paths.js'
export { keyedOutsideGrants } from './binds.js'
export { inputFolders, outputsOutsideWrites } from './grants.js'
export {
  commandWriteReach,
  dependencyReads,
  grantedWriteGlobs,
  isPlaceholder,
  mayWriteFingerprint,
  placeholderSweeper,
  prepareSandbox,
  standAtRoot,
  reachedWithheld,
  sandboxRequestFor,
  sweepPlaceholders,
  tmpUnderDev,
  undeclaredWriteReach,
  untouchedPlaceholderLine,
  withheldLinkLine,
  type Placeholder,
  type SandboxRequest,
  type WithheldLink,
  type WriteReach,
} from './request.js'
export {
  misrootedWriteHint,
  nestedWritesHint,
  othersOutputsHint,
  rootFileWriteHint,
  sandboxFix,
} from './fix.js'
export type { OutputOwner } from './fix.js'
