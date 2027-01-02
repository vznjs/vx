// Module contract. Cross-module imports must come through here; see
// docs/design/module-isolation-2026-06.md and tests/module-boundaries.test.ts.

export {
  assertWritten,
  localDir,
  lstatEach,
  networkedDir,
  networksKnown,
  onNetworkFs,
  onSmbShare,
} from './network-fs.js'
export {
  DISK_FULL_HINT,
  errorCode,
  errorDocument,
  fsRefusal,
  fsRefusalHint,
  isDiskFull,
  isFsRefusal,
  isTmpdirRefusal,
  TMPDIR_HINT,
  isPermissionError,
  ConfigsRefused,
  isUserError,
  PERMISSION_HINT,
  refusal,
  type RefusalParts,
  UserError,
  gitSpawnRefusal,
  isExecutableMissing,
  isSpawnRefused,
  isOutOfFds,
  gitFailure,
  notAWorkTree,
  OUT_OF_FDS_HINT,
  thrownMessage,
  wantsJson,
  REAL_STDOUT_WRITE,
} from './errors.js'
export { configErrorFrame, configRefusal } from './config-frame.js'
export { asOtherSideOfCi, ciProvider, envFlagOn } from './env-flag.js'
export { type EmbeddedBinary, embeddedBinaryPath, helperDirs } from './embedded-binary.js'
export { noteWrite, outputPaced } from './out-pace.js'
export { neverBlock, stopForNoReader, terminalFull, terminalsWritten } from './unread-terminal.js'
export { jsonErrorAt } from './json-position.js'
export { decodeRaw, rawBytes, rawEncode, RawUtf8Decoder } from './raw-utf8.js'
export { keysSorted, xxh3, xxh3hex } from './hash.js'
export {
  type Depends,
  type MemoParts,
  memoParts,
  onlyAbsent,
  type OnlyAbsent,
  type Part,
  unread,
  type Unread,
} from './memo-parts.js'
export {
  beginRun,
  mark,
  timingLines,
  restartTimings,
  untimed,
  span,
  stageTimes,
  type StageTime,
  wallNow,
} from './timing.js'
export { clampInt, formatElapsed, isMeasure, MAX_TIMEOUT_MS, parseDecimalInt } from './num.js'
export {
  jsString,
  asTrees,
  BUN_GLOB_WILDCARDS,
  EXTGLOB,
  grantPrefix,
  isLiteralPattern,
  literalPath,
  scannable,
  taskGlobOf,
  rootedGlob,
  GLOB_WILDCARDS,
  normalizeBunGlob,
  normalizeGlob,
  outputMatcher,
  noteOutputsHeld,
  takenElsewhere,
  outputExcluded,
  outputWritesBegin,
  outputWritesEnded,
  restorableOutput,
  restorableOutputDir,
  setNestedWorktrees,
  setProjectRels,
  treeRoot,
  firstThree,
  printable,
  hasControl,
  relPosix,
  DOT_VX_GITATTRIBUTES,
  DOT_VX_GITIGNORE,
  splitNegations,
  mayWriteIn,
  staticPrefix,
  fixedStart,
  stripTrailingSlash,
  anyTaskGlob,
  isInstalledPath,
  taskGlob,
  outputTreePrefixes,
  wholeSubtreePrefixes,
  slashBraceExpansions,
  braceAlternatives,
  braceExpansionCount,
  braceRange,
  BRACE_RANGE_LIMIT,
  writableUnder,
  homeDir,
  cacheHome,
  storesHome,
} from './paths.js'
export {
  claimExitForSignal,
  dieOf,
  exitClaimedBySignal,
  killGraceMs,
  POST_EXIT_DRAIN_MS,
  settleWithin,
  settleEach,
  teardownTimeoutMs,
  savedDownloadBudgetMs,
  testTimerMs,
  setWorkspaceTimers,
  limitSetting,
  setWorkspaceLimits,
  watchEvaluations,
  evalWatcher,
  type EvalWatch,
} from './settle.js'
export { diskBytes, formatBytes, parseDuration, parseSize, treeBytes } from './size.js'
export {
  cgroupCpuQuota,
  cgroupMemoryLimitBytes,
  machineMemoryBytes,
  allowedCores,
  machineParallelism,
  type CgroupProbe,
} from './cgroup.js'
export { appendTail, createTail, resetTail, tailText, type Tail } from './tail.js'
export { ulid } from './ulid.js'
export { splitTaskId } from './task-id.js'
export { editDistance, listed, nearMatches, nearest } from './edit-distance.js'
export { CORE_VERBS } from './verbs.js'
export { isUnsupportedBun, MIN_BUN, unsupportedBunMessage } from './bun-version.js'
export { executablePath, shellArgv, taskShell } from './which.js'
export { procfsIsOwn } from './procfs.js'
export { IGNORED_SIGNALS_ENV, startedIgnoring, stopAsInit } from './hangup.js'
export { relayedCopy, stopActedOn } from './signal-relay.js'
export {
  asLeadPrints,
  ESSENTIAL_ENV,
  envPatternProblem,
  envExclusions,
  expandEnvNames,
  forgetEnvMatches,
  HOST_ENV,
  type LeadEnv,
  ownEnv,
  setLeadEnv,
  setVxOnlyEnv,
  swapRoot,
  taskEnvSource,
  withoutWorkspaceBins,
} from './essential-env.js'
export {
  gitEnv,
  LOCAL_REPO_ENV,
  helperEnv,
  hideEnvFromTasks,
  noteTaskStart,
  originGitEnv,
  outsideRepoEnv,
} from './hide-env.js'
export {
  checkIgnore,
  checkIgnoreSync,
  dropTracked,
  gitCaseArgs,
  ignoreCaseLies,
  ignoredByGlobs,
  ignoredInputLine,
  ignoreProbes,
  ignoredByContents,
  probePaths,
  gitignoreRuleOf,
  ignoredUnder,
  listedSync,
  nestedRepos,
  newFilesIgnoredSync,
  skipWorktreeSync,
  sparseCheckoutSet,
  sparseLeftDirsSync,
  trackedSync,
  uncheckedSubmoduleSync,
  wholeIgnored,
} from './git-ignored.js'
export { CHECK_ATTR, parseCheckAttrOutput } from './git-attributes.js'
export {
  beforeExit,
  hookStarted,
  owedIfStranded,
  settleBeforeExit,
  settleStranded,
  unsettledHooks,
  awaitedStageHooks,
} from './before-exit.js'
export { OWN_DIR_HINT, refuseForeignCacheDir } from './foreign-cache-dir.js'
export {
  lstatOrAbsent,
  ownOutputFile,
  realPath,
  realpathOf,
  sameDir,
  statOrAbsent,
  unlessBarred,
} from './real-path.js'
export {
  exitOnStop,
  IGNORE_ALL,
  ignoreDir,
  type PendingWrite,
  refuseSymlink,
  renameNew,
  renameOver,
  writeAllOrNone,
  writeNoFollow,
} from './write-file.js'
export {
  heldSecrets,
  holdSecret,
  maskedCommand,
  maskedStreams,
  maskedLine,
  MASKED,
  maskStreams,
  ProcessSecrets,
  secretMask,
  secretNamed,
  type SecretMask,
} from './secret-mask.js'
export {
  isSecretUnavailable,
  SecretBroker,
  type PluginSecrets,
  type SecretRequest,
  type SecretStore,
  type SecretUnavailable,
  type SecretUnavailableReason,
} from './secrets.js'
export { terminalOf, type SecretTerminal } from './hidden-prompt.js'
export {
  DependencySpecError,
  compileTaskPattern,
  dependsOnProblem,
  isTaskPattern,
  parseDependencySpec,
  type DependencySpec,
} from './dependency-spec.js'
export { starPattern } from './star-pattern.js'
export { keepStyleEscapes, stripEscapes } from './plain-text.js'
export { afterRunTime, markStopped, runTime } from './run-clock.js'
export { forgetUmask, modeMatches, peekUmask, restoredMode } from './umask.js'
export type { Inline, Style, Token, Tone } from './styled.js'
export { notify, onNotice, type Notice } from './notice.js'
