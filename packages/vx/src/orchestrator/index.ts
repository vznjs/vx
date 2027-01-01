// Module contract for `orchestrator`. Cross-module imports must come
// through here (enforced by tests/module-boundaries.test.ts).

export {
  run,
  runCore,
  planRun,
  planCore,
  projectAtDir,
  projectNamed,
  nestedRunRefusal,
  ownRunTask,
} from './run.js'
export { CYCLE_INTERRUPT, CYCLE_KEEP_STARTING } from './run-stop.js'
export {
  namesRemote,
  openRemotes,
  prepareRun,
  workspaceCachePolicy,
  type PreparedRun,
} from './prepare.js'
// `vx lock` judges every task's network entries, as a run's sandbox would.
export { sandboxConfigRefusal } from '../sandbox/index.js'
export { missingOutputs } from './attempt-outputs.js'
export { reachedFolders, wholeTreeOf } from './miss-save.js'
export { affectedTaskProjects } from './affected-tasks.js'
export { applyGraphStage } from './graph-stage.js'
export { applyMigration } from './migration.js'
export type { AffectedReason } from './affected-tasks.js'
export {
  discoverProjects,
  discoveryOf,
  lockDiscovery,
  addedByPlugin,
  ignoredConfigRefusal,
  loadProjects,
  loadResolvedProjects,
  loadWorkspacePlugins,
  lockReader,
  type LoadedProjects,
  type LoadProjectsArgs,
  type SparseLeft,
} from './projects.js'
export { computeTaskHash, createHashCache, type HashCache } from './task-hash.js'
export type {
  CoreRunOptions,
  HeldPersistent,
  RunHandoff,
  RunOptions,
  RunSummary,
} from './options.js'
export { commandWindows, type CommandWindows } from './command-windows.js'
export { keepsOutcome, keptByKey, noteStood } from './watch-kept.js'
// Re-surface the cache policy contract (defined in the cache module) so
// embedders constructing RunOptions.cache and the package façade can
// reach it without importing the cache module directly.
export {
  type CacheFlags,
  type CachePolicy,
  FULL_CACHE_POLICY,
  parseCachePolicy,
} from '../cache/index.js'
// The CLI reads a recorded exit code; the runner's convention decodes it.
// It records its own argv quoted as the runner quotes forwarded args.
export { exitSignal, shellQuote } from '../exec/index.js'
export { forwardedSignal, forwardSuspends } from './signals.js'
// `vx cache clean` waits for a run on the workspace before it evicts.
export {
  acquireRunLock,
  holdLockFiles,
  killedRun,
  otherRunEnds,
  refuseInsideRun,
  refuseStoreOfOuterRun,
} from './run-lock.js'
export { type LiveSnapshot, liveSocketPath, liveSocketPaths } from './run-live.js'
export type { RunPlan, PlannedTask, PlanPrediction, CacheStatus } from './plan.js'
export {
  cacheFacts,
  taskArtifacts,
  type ArtifactRun,
  type ArtifactTask,
  type CacheFacts,
  type TaskArtifacts,
} from './task-artifacts.js'
export {
  installPlugins,
  type CacheContext,
  type ExecutorContext,
  type OutputContext,
  type CommandContext,
  type GraphHookContext,
  type KeyHookContext,
  type LockedFile,
  type PluginCommand,
  type ProjectHookContext,
  type ScheduleHookContext,
  type AdmitContext,
  type WorkspaceHookContext,
  type ConfigContext,
  type BranchFacts,
  type DiscoverContext,
  type DiscoveredProject,
  type InstallPluginsArgs,
  type Plugin,
  type PluginContext,
  type PluginHookHandlers,
  type PluginHookName,
  type BaseContext,
  type PluginSetupContext,
  type RunReport,
  type RunReportTask,
  type ExternalMoved,
  type FingerprintChange,
  type FingerprintDigests,
  type FingerprintClaim,
  type FingerprintContext,
  type VxPlugin,
  definePlugin,
  refuseUnknownOptions,
  type PluginOptionKinds,
  type PluginHooks,
  type PluginOrigin,
} from './plugin.js'
export {
  applyConfigHooks,
  applyGraphHooks,
  applyKeyHooks,
  applyProjectHooks,
  applyScheduleHooks,
  claimedAffected,
  claimedExtraFiles,
  claimedDigests,
  claimedExternal,
  fingerprintClaims,
  hasHook,
  pluginFailure,
  REMOTE_CACHE_METHODS,
  resolveCache,
  type CacheHost,
  resolveExecutors,
} from './plugin-host.js'
export {
  declaredOutputs,
  hashExtra,
  lockfileClaim,
  reachDigests,
  withExtraHashes,
  withRecordedExtras,
  type LockfileClaimHooks,
  type LockfileClaimOptions,
  type ExternalDigests,
  type ReachGraph,
} from './lockfile-claim.js'
export { subscribeTelemetry, type TelemetryHandle } from './telemetry-host.js'
// The bounded log-capture buffer every telemetry sink shares — see the
// module header for why one implementation, not one per sink.
export { LOG_WIRE_VERSION, TaskLogBuffer } from './task-log-buffer.js'
export type { TaskLogBundle, TaskLogEntry } from './task-log-buffer.js'
export { assembleRunSummary, createTelemetrySource, TELEMETRY_SCHEMA_VERSION } from './telemetry.js'
export type {
  FailedAttempt,
  RunContextRecord,
  RunStage,
  RunSummaryRecord,
  TaskTelemetry,
  TelemetryContext,
  TelemetryRecord,
  TelemetrySink,
  TelemetrySource,
} from './telemetry.js'
export { deriveStableKeys } from './stable-keys.js'
export type { DeriveStableKeysArgs, StableKey } from './stable-keys.js'
export {
  captureDefaultBranch,
  captureGitContext,
  captureHostContext,
  captureWorkspaceIdentity,
  currentBranch,
  detectCi,
  localBranchScope,
  cacheRefs,
  resolveCacheScope,
} from './run-context.js'
export type { CiContext, GitContext, HostContext, WorkspaceIdentity } from './run-context.js'
export {
  runFailures,
  type RunFailures,
  type TaskFailure,
  type TaskLog,
  taskLog,
} from './run-failures.js'
export { collectInfo, type CollectInfoOptions, type InfoFacts } from './doctor.js'
export { localFloor, type LocalFloor } from './local-floor.js'
export {
  type EndedElsewhere,
  type HostedRun,
  type LedOrder,
  type OtherFacts,
  type RanHere,
} from './hosted-run.js'
export { hostRun, type HostRunOptions } from './host-run.js'
export type { LedRequest } from './led-request.js'
