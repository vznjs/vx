// What a run tells the people and programs watching it: the event stream
// every output surface subscribes to, the terminal renderer (framed task
// output, the status line, the summary, the forecast) and the plain
// output for non-TTY runs. It renders outcomes it is handed; it never
// runs a task or reads the cache.
export {
  busLogger,
  createEventBus,
  type EventBus,
  type OutcomeView,
  outcomeWord,
  missingOutputsReason,
  projectNode,
  hearsReplay,
  projectOutcome,
  outcomeLabel,
  ranNoCache,
  replayHeard,
  type Measure,
  type RunEvent,
  type RunEventSubscriber,
  type RunStartInfo,
  skippedReason,
  type TaskView,
  terminalSubscriber,
  toWireEvent,
  type WireEvent,
  wireForwarder,
} from './events.js'
export {
  type DefaultLogger,
  defaultLogger,
  type Logger,
  type OutputView,
  resolveOutputView,
  warnOf,
} from './logger.js'
export {
  formatPersistentList,
  formatRecordedRow,
  formatSize,
  planList,
  type PlannedRow,
  shownCommand,
  taskList,
} from './framed-output.js'
export { createForecast } from './forecast.js'
export { plainOutput, terminalOutput } from './plain-output.js'
export type { LiveUsage } from './status-line.js'
export { formatOutcomeTable, formatRunSummary, neverStarted, type RunContext } from './summary.js'
export { drawMigration } from './migration.js'
