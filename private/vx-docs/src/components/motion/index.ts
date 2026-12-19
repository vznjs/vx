// The docs' motion pictures. A run on a timeline: `<RunStory story={caching} />`
// (story.ts). A graph that lights up or becomes the run: `<GraphStory story={dependsRun} />`
// (graph.ts). A run's result in place of its terminal output:
// `<RunResult result={cachingRuns[0]} />` (result.ts).
export { default as RunStory } from './RunStory.astro'
export { default as GraphStory } from './GraphStory.astro'
export { default as RunResult } from './RunResult.astro'
export { default as RunTable } from './RunTable.astro'
export { default as TimeBars } from './TimeBars.astro'
export { default as Verdict } from './Verdict.astro'
export { default as WhyChain } from './WhyChain.astro'
export { default as Report } from './Report.astro'
export { cachingRuns, quickstartRuns } from './result.js'
export {
  affected,
  caching,
  criticalPath,
  dependsRun,
  dteSpread,
  inputsKey,
  remoteCacheRun,
  sandboxReads,
  watch,
} from './stories.js'
