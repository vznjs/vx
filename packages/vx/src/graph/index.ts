// Module contract. Cross-module imports must come through here; see
// docs/design/module-isolation-2026-06.md and tests/module-boundaries.test.ts.

export {
  DependencySpecError,
  compileTaskPattern,
  isTaskPattern,
  parseDependencySpec,
  type DependencySpec,
} from '../util/index.js'
export {
  type FoldCandidate,
  foldedDeps,
  foldReach,
  isGroupTask,
  keyedDeps,
  refuseFiltersThroughGroups,
  selectFoldedDeps,
} from './folds.js'
export { DEFAULT_BUILD, isDefaultBuild } from './default-build.js'
export { computeReverseDepCount } from './priorities.js'
export { idOfTask, isTwin, setStandIns, setTwinOf, type StandIns, standInsOf } from './stand-ins.js'
export { criticalPath } from './critical-path.js'
export { taskDefinition, taskDefinitions } from './definition.js'
export {
  exitCodeOf,
  failedOnRefusals,
  observesKey,
  type InputChanges,
  RestoreDemoted,
  isKeyFailed,
  isStarting,
  KeyFailed,
  markKeyFailed,
  markStarting,
  markOutputsFailed,
  OutputsFailed,
  outputsFailedOf,
  RestoreFailed,
  type AbortedOutcome,
  type FailedOutcome,
  type OutcomeAttempts,
  type OutcomeCache,
  type OutcomePlacement,
  type OutcomeSandbox,
  type OutcomeTiming,
  type OutcomeUsage,
  laidUnder,
  type SandboxFix,
  type SkippedOutcome,
  type SucceededOutcome,
  type TaskOutcome,
} from './outcome.js'
export {
  deadServerBehind,
  idleServers,
  runGraph,
  type ScheduleOptions,
  thrownLine,
  thrownOutcome,
} from './scheduler.js'
export {
  type CacheSource,
  deriveCacheSource,
  isCacheHit,
  isPassStatus,
  TASK_STATUSES,
  type TaskStatus,
} from './task-status.js'
export {
  buildTaskGraph,
  checkGraph,
  declaredTask,
  excludeDependencies,
  expandRequested,
  type GraphRules,
  markShared,
  markSharedOutside,
  markSurfacedDeps,
  outputCovers,
  leavingTasks,
  outputsOverlap,
  outputTakenBack,
  type TaskNode,
  undeclaredDepsError,
  unresolvedRequests,
} from './task-graph.js'
