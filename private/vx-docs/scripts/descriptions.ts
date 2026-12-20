// The search snippet and share-card text of each imported page, by URL.
// The first paragraph of a reference page is written to open the page, not
// to sit alone under a link: cut at 158 characters it ended mid-thought.
// A design note keeps its first paragraph.
export const DESCRIPTIONS: Readonly<Record<string, string>> = {
  'overview/':
    'The technical overview of vx: a task orchestrator with a content-addressed cache, shipped as one binary. What each part does and where to read more.',
  'architecture/':
    'How @vzn/vx is built: the run pipeline, the modules, and where plugins plug in. Read it before the per-module pages.',
  'execution/':
    'What happens between typing vx run build and a task passing or failing, step by step, with the source file behind each step.',
  'flows/':
    'Common vx scenarios drawn end to end, such as a cache hit, a miss and a remote download, each with the source files involved.',
  'caching/':
    'How vx builds a task’s cache key, what it stores, and how a hit puts the outputs back. The full reference for the local and remote cache.',
  'optimizations/':
    'Every performance decision vx ships, why it is safe, and the rule that keeps it correct. Read it before you change the warm path.',
  'benchmarks/':
    'vx against Turborepo, Nx and Vite Task on the same workspace, measured again on every change to vx.',
  'comparison/': 'What vx, Turborepo, Nx and Vite Task each do, side by side.',
  'patterns/':
    'What vx took from Turborepo and Nx on purpose, and where it reached the same answer on its own.',
  'parity/':
    'What a Turborepo or Nx user relies on, how to write it in vx, and the test that proves vx does it.',
  'upstream-ledger/':
    'Real Turborepo and Nx bug reports that could happen in vx, each checked against vx and, where it could, held by a test.',
  'all-features/':
    'Every vx feature on one page, one line each, grouped by what it is for, with the command, flag, config key or plugin behind it.',
  'api/':
    'Every export of @vzn/vx with its signature, generated from the source so it never drifts.',
  'compare/turbo-nx-support/':
    'Every key in turbo.json, nx.json and project.json, and what turbo() or nx() from @vzn/vx-migrate does with each one.',
  'cli/': 'Every vx command, flag and output, with a page for each command.',
  'cli/run/':
    'vx run runs the tasks you name in dependency order and skips any whose inputs did not change. Its flags, dry runs, profiles and the sandbox.',
  'cli/pipeline/':
    'vx pipeline runs a pipeline saved in .vx/workspace.ts, so your machine and CI run the same tasks with the same flags.',
  'cli/lock/':
    'vx lock evaluates every vx.config once and saves the result in .vx/projects.lock. Runs read the lock, never your configs.',
  'cli/plugin-commands/':
    'A plugin declared in .vx/workspace.ts can add its own commands to vx. How they are listed, run and told apart.',
  'cli/environment-variables/':
    'Every vx setting has an environment variable named after its path, such as VX_RUN_TIMEOUT for run.timeout. A flag beats the variable.',
  'modules/':
    'One page per source module of @vzn/vx: what it owns, the contract other modules use, and the files behind it.',
  'modules/public-surface/':
    'The public API of @vzn/vx: everything you can import from @vzn/vx. Everything else under src/ is internal.',
  'modules/cache/':
    'The cache module: computing cache keys, storing entries, and putting a task’s outputs back on a hit.',
  'modules/cli/':
    'The cli module: how the command line becomes a verb, and the contract every verb follows.',
  'modules/exec/':
    'The exec module: spawning a task’s command, its environment, and stopping the command with everything it started.',
  'modules/graph/':
    'The graph module: turning the tasks you asked for into a task graph, and the scheduler that runs it.',
  'modules/history/':
    'The history module: what each run records, and how vx reads it back for durations, flaky tasks, vx last and vx why.',
  'modules/memo/':
    'The memo module: what a warm run remembers on this machine, such as file hashes and lockfile parses, and when it forgets.',
  'modules/orchestrator/':
    'The orchestrator module: the run pipeline, where each task runs, the plugin stages, and the facts vx info reports.',
  'modules/report/':
    'The report module: the run’s event stream and the terminal output built from it.',
  'modules/sandbox/':
    'The sandbox module: running a task where it can touch only what it was granted, and reporting what it tried to touch.',
  'modules/ui/':
    'The ui module draws every line vx prints. Commands, the run screen and plugins all build their output from its parts.',
  'modules/util/':
    'The util module: spawning a command and streaming its output, timing, errors and the other shared helpers.',
  'modules/workspace/':
    'The workspace module: finding the workspace root and its projects, evaluating configs, and choosing what a run includes.',
  'plugins/vx-cache/':
    'vxCache() connects vx on CI to a cache server you host, so a task built once is downloaded everywhere else.',
  'plugins/vx-cache-server/':
    'A cache server for vx that you host yourself, so every CI job reuses what another one built. Runs on Bun, Docker or Cloudflare Workers.',
  'plugins/vx-ci/':
    'GitHub Actions and GitLab CI integration for vx: branch and cache scope from the CI event, sandbox setup on the runner, and a job summary.',
  'plugins/vx-dte/':
    'Distributed task execution for vx. One vx run spreads its tasks over workers your own CI starts, and you see it as one run.',
  'plugins/vx-dte-server/':
    'The relay for Distributed task execution that you host. It passes messages between a vx run and its CI workers and stores nothing.',
  'plugins/vx-history/':
    'Learns how long each task took before and starts the tasks that hold up the most work first.',
  'plugins/vx-history-server/':
    'A server you host that keeps task timings, so a fresh CI runner knows which tasks take longest and starts them first.',
  'plugins/vx-lockfile/':
    'bun(), pnpm(), npm() and yarn() read your lockfile, so each task is keyed on its own dependencies and an install re-runs only what it changed.',
  'plugins/vx-migrate/':
    'Move a Turborepo, Nx, Vite Task or package.json scripts repo to vx with one command, or run it on vx as it is while you try vx.',
  'plugins/vx-otel/':
    'Send every vx run, its tasks, metrics and logs to any OpenTelemetry backend over OTLP.',
  'plugins/vx-sandbox/':
    'Run each task in a sandbox that shows it only the files and hosts you grant, and names what it reached for outside them.',
  'plugins/vx-reapi/':
    'Use a Bazel Remote Execution API server, such as BuildBuddy or Buildbarn, as vx’s remote cache or to run tasks on its workers.',
  'switchboard/':
    'The protocol behind Distributed task execution: how a vx run and its CI workers reach each other through a relay when none takes an inbound connection.',
}
